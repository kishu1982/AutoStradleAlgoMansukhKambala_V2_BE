import { Injectable, OnModuleInit, Logger } from '@nestjs/common';

import { InjectRepository } from '@nestjs/typeorm';
import { MongoRepository } from 'typeorm';

import { OrdersService } from 'src/orders/orders.service';
import { MarketService } from 'src/market/market.service';

import { ExchangeOrder } from './exchange-entities/exchange-order.entity';
import { ExchangeTrade } from './exchange-entities/exchange-trade.entity';
import { ExchangeNetPosition } from './exchange-entities/exchange-net-position.entity';

import { Cron } from '@nestjs/schedule';
import { ConfigService } from '@nestjs/config';
import { ExchangeLocalStoreHelper } from './exchange-local-store.helper';

@Injectable()
export class ExchangeDataService implements OnModuleInit {
  private readonly logger = new Logger(ExchangeDataService.name);
  private clientUid = ''; // for future use if needed in filter or anywhere else, can be set from env or config

  // ⭐ memory cache
  // private orderCache: any[] = [];
  // private tradeCache: any[] = [];
  // private netPositionCache: any[] = [];

  private inFlight = { order: false, trade: false, position: false };

  private lastCleanupDate = '';

  // process to control heap memory
  private lastPositionSyncAt = 0;
  private lastOrderSyncAt = 0;
  private lastTradeSyncAt = 0;
  private readonly MIN_SYNC_INTERVAL_MS = 500; // don't force more than 2 broker calls/sec

  // ⭐ three independent queues so a force-fetch of one resource
  // never waits behind an unrelated sync
  private orderSyncPromise: Promise<void> = Promise.resolve();
  private tradeSyncPromise: Promise<void> = Promise.resolve();
  private positionSyncPromise: Promise<void> = Promise.resolve();

  // ⭐ separate queues purely for the background DB writes, so that
  // e.g. two rapid net-position syncs don't run their deleteMany+insertMany
  // concurrently and interleave. These never block a getter — they only
  // serialize against each other.
  private orderPersistPromise: Promise<void> = Promise.resolve();
  private tradePersistPromise: Promise<void> = Promise.resolve();
  private positionPersistPromise: Promise<void> = Promise.resolve();

  constructor(
    @InjectRepository(ExchangeOrder)
    private readonly orderRepo: MongoRepository<ExchangeOrder>,

    @InjectRepository(ExchangeTrade)
    private readonly tradeRepo: MongoRepository<ExchangeTrade>,

    @InjectRepository(ExchangeNetPosition)
    private readonly netPositionRepo: MongoRepository<ExchangeNetPosition>,

    private readonly ordersService: OrdersService,
    private readonly marketService: MarketService,
    private readonly configService: ConfigService,
    private readonly localStore: ExchangeLocalStoreHelper,
  ) {
    this.clientUid = this.configService.get<string>('NOREN_CLIENT_ID') || '';
  }

  // --------------------------------
  // MODULE INIT
  // --------------------------------

  async onModuleInit() {
    try {
      this.logger.log('ExchangeDataService initialized');

      // 👇 wipe local files first, so the current filter setting rebuilds everything
      await this.localStore.resetAll();

      await this.cleanupStaleOrdersAndTrades(); // catches up after restarts/downtime

      // await Promise.all([
      //   this.queue('order', () => this.syncOrderBook()),
      //   this.queue('trade', () => this.syncTradeBook()),
      //   this.queue('position', () => this.syncNetPositions()),
      // ]);
      // now need to run one by one as dependency is their
      await this.queue('order', () => this.syncOrderBook());
      await this.queue('trade', () => this.syncTradeBook());
      await this.queue('position', () => this.syncNetPositions());
    } catch (err) {
      this.logger.error('Module init failed', err?.stack || err);
    }
  }

  // clean up midnight stale orders/trades (from previous days) — this is a backup in case the daily cleanup didn't run for some reason
  @Cron('0 0 * * *', { timeZone: 'Asia/Kolkata' })
  async cleanupMidnight() {
    await this.cleanupStaleOrdersAndTrades();
  }
  // and before market open
  @Cron('0 30 8 * * 1-5', { timeZone: 'Asia/Kolkata' }) // before market open, safety net
  async cleanupPreMarket() {
    await this.cleanupStaleOrdersAndTrades();
  }

  // --------------------------------
  // SAFE EXECUTOR
  // --------------------------------

  private async safeSync(fn: () => Promise<void>) {
    try {
      await fn();
    } catch (err) {
      this.logger.error('Sync failed', err?.stack || err);
    }
  }

  // --------------------------------
  // PER-RESOURCE QUEUE
  // --------------------------------

  private queue(
    which: 'order' | 'trade' | 'position',
    fn: () => Promise<void>,
  ): Promise<void> {
    const prevMap = {
      order: this.orderSyncPromise,
      trade: this.tradeSyncPromise,
      position: this.positionSyncPromise,
    };
    const previous = prevMap[which];

    const current = previous.then(() => this.safeSync(fn));

    if (which === 'order') this.orderSyncPromise = current;
    if (which === 'trade') this.tradeSyncPromise = current;
    if (which === 'position') this.positionSyncPromise = current;

    return current;
  }

  // fire-and-forget writes go through here so they serialize against each
  // other (no interleaved deleteMany/insertMany) without ever blocking a
  // getter — callers never await this
  private queuePersist(
    which: 'order' | 'trade' | 'position',
    fn: () => Promise<void>,
  ): void {
    const prevMap = {
      order: this.orderPersistPromise,
      trade: this.tradePersistPromise,
      position: this.positionPersistPromise,
    };
    const previous = prevMap[which];

    const current = previous.then(() => this.safeSync(fn));

    if (which === 'order') this.orderPersistPromise = current;
    if (which === 'trade') this.tradePersistPromise = current;
    if (which === 'position') this.positionPersistPromise = current;
  }

  // --------------------------------
  // SCHEDULER EVERY 2 SEC (background refresh for cached reads)
  // --------------------------------

  // @Cron('*/2 * * * * *')
  // async autoSyncScheduler() {
  //   try {
  //     // fire independently, don't serialize them behind each other
  //     this.queue('order', () => this.syncOrderBook());
  //     this.queue('trade', () => this.syncTradeBook());
  //     this.queue('position', () => this.syncNetPositions());
  //   } catch (err) {
  //     this.logger.error('Scheduler error', err?.stack || err);
  //   }
  // }

  @Cron('*/2 * * * * *')
  async autoSyncScheduler() {
    const run = (
      k: 'order' | 'trade' | 'position',
      fn: () => Promise<void>,
    ) => {
      if (this.inFlight[k]) return; // previous sync still running, skip this tick
      this.inFlight[k] = true;
      this.queue(k, fn).finally(() => (this.inFlight[k] = false));
    };
    run('order', () => this.syncOrderBook());
    run('trade', () => this.syncTradeBook());
    run('position', () => this.syncNetPositions());
  }

  // --------------------------------
  // DAILY CLEANUP — was previously a deleteMany({tradeDate: {$ne: today}})
  // run on EVERY order/trade sync (i.e. every 2s, plus every getOrders/
  // getTrades call). That's an unindexed inequality scan on the whole
  // collection, paid every single call. Once a day is plenty.
  // --------------------------------

  @Cron('0 0 * * *') // midnight server time — adjust if you need IST specifically
  async cleanupStaleOrdersAndTrades() {
    const today = this.todayIST();
    if (this.lastCleanupDate === today) return; // already done today

    try {
      const [o, t] = await Promise.all([
        this.orderRepo.deleteMany({ tradeDate: { $ne: today } as any }),
        this.tradeRepo.deleteMany({ tradeDate: { $ne: today } as any }),
      ]);

      // await this.localStore.cleanupStale(['orders', 'trades']);
      await this.localStore.cleanupStale([
        'orders',
        'trades',
        'websocket-orders',
      ]);
      this.lastCleanupDate = today;
      this.logger.log(
        `Cleanup done. Deleted orders: ${o?.deletedCount ?? 0}, trades: ${t?.deletedCount ?? 0}`,
      );
    } catch (err) {
      this.logger.error(
        'cleanupStaleOrdersAndTrades failed',
        err?.stack || err,
      );
    }
  }
  // @Cron('0 0 * * *') // midnight server time — adjust if you need IST specifically
  // async cleanupStaleOrdersAndTrades() {
  //   try {
  //     const today = new Date().toISOString().split('T')[0];

  //     await Promise.all([
  //       this.orderRepo.deleteMany({ tradeDate: { $ne: today } as any }),
  //       this.tradeRepo.deleteMany({ tradeDate: { $ne: today } as any }),
  //     ]);

  //     this.logger.log('Daily cleanup of stale orders/trades complete');
  //   } catch (err) {
  //     this.logger.error(
  //       'cleanupStaleOrdersAndTrades failed',
  //       err?.stack || err,
  //     );
  //   }
  // }

  // --------------------------------
  // CACHE LOADER (used only if you ever need to hydrate from DB, e.g. after a restart)
  // --------------------------------
  // disabled this function as nothing left in memory cache, now using local file for cache, so no need to load from DB
  // async loadAllCachesFromDB() {
  //   try {
  //     this.orderCache = await this.orderRepo.find();
  //     this.tradeCache = await this.tradeRepo.find();
  //     this.netPositionCache = await this.netPositionRepo.find();
  //   } catch (err) {
  //     this.logger.error('Cache load failed', err?.stack || err);
  //   }
  // }

  // --------------------------------
  // FRESH GETTERS — always hit the broker, then return
  // Use these wherever staleness could cause a trading mistake
  // (execution decisions, RMS exit checks, reconciliation, etc.)
  // --------------------------------

  // // old getter without heap memory control
  // async getNetPositions() {
  //   await this.queue('position', () => this.syncNetPositions());
  //   return this.netPositionCache;
  // }

  // async getOrders() {
  //   await this.queue('order', () => this.syncOrderBook());
  //   return this.orderCache;
  // }

  // async getTrades() {
  //   await this.queue('trade', () => this.syncTradeBook());
  //   return this.tradeCache;
  // }

  // with heap memory control
  // async getNetPositions() {
  //   const now = Date.now();
  //   if (now - this.lastPositionSyncAt < this.MIN_SYNC_INTERVAL_MS) {
  //     return this.netPositionCache;
  //   }
  //   this.lastPositionSyncAt = now;
  //   await this.queue('position', () => this.syncNetPositions());
  //   return this.netPositionCache;
  // }
  async getNetPositions() {
    const now = Date.now();
    if (now - this.lastPositionSyncAt < this.MIN_SYNC_INTERVAL_MS) {
      return this.localStore.readNetPositions();
    }
    this.lastPositionSyncAt = now;
    await this.refreshPositions();
    return this.localStore.readNetPositions();
  }

  // async getOrders() {
  //   const now = Date.now();
  //   if (now - this.lastOrderSyncAt < this.MIN_SYNC_INTERVAL_MS) {
  //     return this.orderCache;
  //   }
  //   this.lastOrderSyncAt = now;
  //   await this.queue('order', () => this.syncOrderBook());
  //   return this.orderCache;
  // }

  async getOrders() {
    const now = Date.now();
    if (now - this.lastOrderSyncAt < this.MIN_SYNC_INTERVAL_MS) {
      return this.localStore.readOrders();
    }
    this.lastOrderSyncAt = now;
    await this.queue('order', () => this.syncOrderBook());
    return this.localStore.readOrders();
  }

  // async getTrades() {
  //   const now = Date.now();
  //   if (now - this.lastTradeSyncAt < this.MIN_SYNC_INTERVAL_MS) {
  //     return this.tradeCache;
  //   }
  //   this.lastTradeSyncAt = now;
  //   await this.queue('trade', () => this.syncTradeBook());
  //   return this.tradeCache;
  // }
  async getTrades() {
    const now = Date.now();
    if (now - this.lastTradeSyncAt < this.MIN_SYNC_INTERVAL_MS) {
      return this.localStore.readTrades();
    }
    this.lastTradeSyncAt = now;
    await this.queue('trade', () => this.syncTradeBook());
    return this.localStore.readTrades();
  }

  // --------------------------------
  // CACHED GETTERS — instant, no broker round trip
  // Use these for non-urgent reads (UI polling, logging, low-priority checks)
  // --------------------------------

  // getCachedNetPositions() {
  //   return this.netPositionCache;
  // }
  async getCachedNetPositions() {
    // now async, reads the local file
    return this.localStore.readNetPositions();
  }

  // getCachedOrders() {
  //   return this.orderCache;
  // }
  async getCachedOrders() {
    // now async, reads the local file
    return this.localStore.readOrders();
  }

  // getCachedTrades() {
  //   return this.tradeCache;
  // }
  async getCachedTrades() {
    // now async, reads the local file
    return this.localStore.readTrades();
  }

  // --------------------------------
  // SYNC METHODS
  // --------------------------------

  // private async syncOrderBook() {
  //   const data = await this.ordersService.getOrderBook();
  //   const orders = data?.trades ?? [];

  //   // ⭐ Update memory cache FIRST — this is what getOrders() is waiting on.
  //   // DB persistence below does not block the getter.
  //   this.orderCache = orders.map((order) => ({
  //     norenordno: order.norenordno,
  //     exchordid: order.exchordid,
  //     tradeDate: new Date().toISOString().split('T')[0],
  //     raw: order,
  //   }));

  //   // fire-and-forget persistence — history/audit only, not on the read path
  //   // — serialized against other order-book persists, but never blocks the getter
  //   this.queuePersist('order', () =>
  //     this.syncCollection(this.orderRepo, orders),
  //   );
  // }
  private async syncOrderBook() {
    const data = await this.ordersService.getOrderBook();
    const orders = data?.trades ?? [];

    // local file replaces orderCache (filtered by ui_dev_code, append-only)
    await this.localStore.mergeOrders(orders);

    // Mongo persistence unchanged
    this.queuePersist('order', () =>
      this.syncCollection(this.orderRepo, orders),
    );
  }

  // private async syncTradeBook() {
  //   const data = await this.ordersService.getTradeBook();
  //   const trades = data?.trades ?? [];

  //   // ⭐ Update memory cache FIRST — this is what getTrades() is waiting on.
  //   this.tradeCache = trades.map((trade) => ({
  //     norenordno: trade.norenordno,
  //     exchordid: trade.exchordid,
  //     tradeDate: new Date().toISOString().split('T')[0],
  //     raw: trade,
  //   }));

  //   // fire-and-forget persistence — serialized against other trade persists,
  //   // never blocks the getter
  //   this.queuePersist('trade', () =>
  //     this.syncCollection(this.tradeRepo, trades),
  //   );
  // }

  private async syncTradeBook() {
    const data = await this.ordersService.getTradeBook();
    const trades = data?.trades ?? [];

    // local file replaces tradeCache (only trades matching saved orders, append-only)
    const added = await this.localStore.mergeTrades(trades);

    // Mongo: write only the newly added trades instead of the whole book every 2s
    if (added.length) {
      this.queuePersist('trade', () =>
        this.syncCollection(this.tradeRepo, added),
      );
    }
  }

  // private async syncNetPositions() {
  //   this.logger.warn('SYNC NETPOS START');

  //   const response = await this.ordersService.getNetPositions();

  //   this.logger.warn('BROKER RESPONSE RECEIVED');

  //   const positions = response?.data ?? [];
  //   this.logger.warn(`POSITIONS = ${positions.length}`);

  //   const docs = positions.length
  //     ? positions.map((pos) => ({
  //         token: pos.token,
  //         tsym: pos.tsym,
  //         raw: pos,
  //       }))
  //     : [];

  //   // ⭐ Update cache FIRST — this is what getNetPositions() is waiting on.
  //   // Persistence to Mongo below does not block the getter, and is
  //   // serialized against any other in-flight net-position persist.
  //   this.netPositionCache = docs;

  //   this.queuePersist('position', () => this.persistNetPositions(docs));

  //   this.logger.warn('SYNC NETPOS END');
  // }

  // fire-and-forget DB persistence for net positions — history/audit only,
  // never on the read path. Cache is already fresh by the time this runs.
  private async syncNetPositions() {
    const response = await this.ordersService.getNetPositions();
    const positions = response?.data ?? [];

    const docs = positions.map((pos) => ({
      token: pos.token,
      tsym: pos.tsym,
      raw: pos,
    }));

    // local file replaces netPositionCache (as is, or recalculated from trades)
    await this.localStore.saveNetPositions(docs);

    // Mongo persistence unchanged (broker data)
    this.queuePersist('position', () => this.persistNetPositions(docs));
  }

  private async persistNetPositions(docs: any[]) {
    await this.netPositionRepo.deleteMany({});

    if (docs.length) {
      await this.netPositionRepo.insertMany(docs);
    }
  }

  // retry until broker reflects a non-zero position, or give up after maxRetry
  // async waitForFreshNetPositions(maxRetry = 3) {
  //   for (let i = 1; i <= maxRetry; i++) {
  //     const positions = await this.getNetPositions();

  //     const hasLivePosition = positions.some(
  //       (p) => Number(p.raw?.netqty ?? 0) !== 0,
  //     );

  //     if (hasLivePosition) {
  //       return positions;
  //     }

  //     await new Promise((resolve) => setTimeout(resolve, 200));
  //   }

  //   return this.getNetPositions();
  // }
  async waitForFreshNetPositions(maxRetry = 3) {
    for (let i = 1; i <= maxRetry; i++) {
      const positions = await this.forceNetPositionSync();

      const hasLivePosition = positions.some(
        (p) => Number(p.raw?.netqty ?? 0) !== 0,
      );

      if (hasLivePosition) {
        return positions;
      }

      await new Promise((resolve) => setTimeout(resolve, 200));
    }

    return this.forceNetPositionSync();
  }

  private async syncCollection(repo: MongoRepository<any>, trades: any[]) {
    try {
      const today = new Date().toISOString().split('T')[0];

      // ⭐ IMPORTANT FIX
      if (!Array.isArray(trades) || trades.length === 0) {
        this.logger.debug('No trades received. Skipping bulkWrite.');
        return;
      }

      const operations = trades.map((trade) => ({
        updateOne: {
          filter: {
            norenordno: trade.norenordno,
            exchordid: trade.exchordid,
          },
          update: {
            $set: {
              norenordno: trade.norenordno,
              exchordid: trade.exchordid,
              tradeDate: today,
              raw: trade,
            },
          },
          upsert: true,
        },
      }));

      // extra safety
      if (!operations.length) {
        this.logger.debug('Bulk operations empty. Skipping.');
        return;
      }

      await repo.bulkWrite(operations);
    } catch (err) {
      this.logger.error('syncCollection failed', err?.stack || err);
    }
  }

  // --------------------------------
  // FOR GIVING CLIENT ID ON WHICH ALGO IS RUNNING
  // --------------------------------
  getClientUid() {
    return { AlgoId: this.clientUid };
  }

  // --------------------------------
  // SAVE WEBSOCKET ORDER EVENTS
  // --------------------------------

  async saveWebsocketOrderEvent(order: any): Promise<void> {
    await this.localStore.saveWebsocketOrder(order);
  }

  // --------------------------------
  // PUBLIC FORCE SYNC (Websocket trigger)
  // --------------------------------

  // async forceSyncFromWebsocket() {
  //   try {
  //     this.logger.log('Websocket triggered exchange sync');

  //     await Promise.all([
  //       this.queue('order', () => this.syncOrderBook()),
  //       this.queue('trade', () => this.syncTradeBook()),
  //       this.queue('position', () => this.syncNetPositions()),
  //     ]);

  //     // const orders = this.getCachedOrders();
  //     const orders = await this.getCachedOrders();
  //     const trades = this.getCachedTrades();
  //     const netPositions = this.getCachedNetPositions();

  //     this.logger.log(
  //       `Sync complete. Orders: ${orders.length}, Trades: ${trades.length}, NetPositions: ${netPositions.length}`,
  //     );
  //   } catch (err) {
  //     this.logger.error('forceSyncFromWebsocket failed', err?.stack || err);
  //   }
  // }
  async forceSyncFromWebsocket() {
    try {
      this.logger.log('Websocket triggered exchange sync');

      // await this.queue('order', () => this.syncOrderBook());
      // await Promise.all([
      //   this.queue('trade', () => this.syncTradeBook()),
      //   this.queue('position', () => this.syncNetPositions()),
      // ]);
      // now one by one to avoid race conditions in local file writes, as trades depend on orders and positions depend on trades
      await this.queue('order', () => this.syncOrderBook());
      await this.queue('trade', () => this.syncTradeBook());
      await this.queue('position', () => this.syncNetPositions());

      const orders = await this.getCachedOrders();
      const trades = await this.getCachedTrades();
      const netPositions = await this.getCachedNetPositions();

      this.logger.log(
        `Sync complete. Orders: ${orders.length}, Trades: ${trades.length}, NetPositions: ${netPositions.length}`,
      );
    } catch (err) {
      this.logger.error('forceSyncFromWebsocket failed', err?.stack || err);
    }
  }

  // kept as a thin explicit wrapper — same as calling getNetPositions(),
  // provided for readability at call sites that want to be explicit
  // about "force a fresh sync" intent
  // async forceNetPositionSync() {
  //   await this.queue('position', () => this.syncNetPositions());
  //   return this.netPositionCache;
  // }
  // async forceNetPositionSync() {
  //   this.lastPositionSyncAt = Date.now();
  //   await this.queue('position', () => this.syncNetPositions());
  //   return this.netPositionCache;
  // }

  async forceNetPositionSync() {
    this.lastPositionSyncAt = Date.now();
    await this.refreshPositions();
    return this.localStore.readNetPositions();
  }

  private todayIST(): string {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
    }).format(new Date()); // YYYY-MM-DD
  }

  // with the account filter on, net positions are derived from saved trades,
  // so a forced refresh must refresh orders -> trades first
  private async refreshPositions() {
    if (this.localStore.isFilterEnabled()) {
      await this.queue('order', () => this.syncOrderBook());
      await this.queue('trade', () => this.syncTradeBook());
    }
    await this.queue('position', () => this.syncNetPositions());
  }
}
