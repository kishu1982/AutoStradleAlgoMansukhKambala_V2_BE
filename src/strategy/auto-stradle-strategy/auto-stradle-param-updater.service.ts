import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Interval } from '@nestjs/schedule';
import * as fs from 'fs';
import * as path from 'path';
import { AutoStradleStrategyService } from './auto-stradle-strategy.service';
import { InstrumentInfo } from './interfaces/local-instrumentInfo-interface';

interface IndexDef {
  name: string;
  indexKey: string; // config "exchange|tokenNumber"
  futExchange: 'NFO' | 'BFO';
  futSymbols: string[]; // accepted "symbol" values in instruments.json
}

interface FutureContract {
  key: string; // exchange|token
  tradingSymbol: string;
  expiry: string;
  expiryNum: number; // yyyymmdd
}

interface FutureTick {
  bp1?: number;
  sp1?: number;
  h?: number;
  l?: number;
  ap?: number;
}

interface CalcResult {
  mean: number;
  vwapPct: number; // fraction: 0.0015 = 0.15%
  highPct: number;
  lowPct: number;
  ceAmountMultiplier: number;
  exitRatioCe: number;
  neutralizeTriggerRatioCe: number;
  neutralizeTriggerRatioPe: number;
}

const INDEXES: IndexDef[] = [
  {
    name: 'NIFTY',
    indexKey: 'NSE|26000',
    futExchange: 'NFO',
    futSymbols: ['NIFTY'],
  },
  {
    name: 'BANKNIFTY',
    indexKey: 'NSE|26009',
    futExchange: 'NFO',
    futSymbols: ['BANKNIFTY'],
  },
  {
    name: 'SENSEX',
    indexKey: 'BSE|1',
    futExchange: 'BFO',
    futSymbols: ['SENSEX', 'BSXFUT'],
  },
];

const MONTHS = [
  'JAN',
  'FEB',
  'MAR',
  'APR',
  'MAY',
  'JUN',
  'JUL',
  'AUG',
  'SEP',
  'OCT',
  'NOV',
  'DEC',
];

const MARKET_OPEN_MIN = 9 * 60 + 15; // 09:15 IST
const MARKET_CLOSE_MIN = 15 * 60 + 45; // 15:45 IST

// max investment = amountForLotCalEachLeg * this value
const MAX_INVESTMENT_MULTIPLIER = 6;

@Injectable()
export class AutoStradleParamUpdaterService implements OnModuleInit {
  private readonly logger = new Logger(AutoStradleParamUpdaterService.name);

  private readonly enabled: boolean;
  private readonly dryRun: boolean;
  private readonly debug: boolean;

  private configs: any[] = []; // in-memory config cache
  private futures = new Map<string, FutureContract>(); // indexKey -> contract
  private ticks = new Map<string, FutureTick>(); // future key -> merged tick
  private lastWriteAt = new Map<string, number>(); // configId -> ms
  private lastDebugAt = new Map<string, number>(); // log throttle

  private resolvedDate = '';
  private wasMarketOpen = false;
  private isProcessing = false;

  constructor(
    private readonly configService: ConfigService,
    private readonly autoStradleService: AutoStradleStrategyService,
  ) {
    const flag = (name: string, def: string) =>
      String(this.configService.get(name, def)).trim().toLowerCase() === 'true';

    this.enabled = flag('autoupdateStradleExecutionParameter', 'false');
    this.dryRun = flag('autoupdateStradleDryRun', 'false');
    this.debug = flag('autoupdateStradleDebug', 'true'); // temporary
  }

  async onModuleInit() {
    if (!this.enabled) {
      this.logger.warn(
        '[AUTOPARAM] Disabled (autoupdateStradleExecutionParameter != true)',
      );
      return;
    }
    this.logger.log(
      `[AUTOPARAM] Enabled | dryRun=${this.dryRun} | debug=${this.debug}`,
    );
    this.resolveFutures();
    await this.refreshConfigs();
  }

  // =====================================================
  // TICKS: cache only. No DB access and no calculation here.
  // =====================================================
  handleTick(feed: any): void {
    if (!this.enabled || !feed?.e || !feed?.tk) return;

    const key = `${feed.e}|${feed.tk}`;
    let isOurFuture = false;
    for (const f of this.futures.values()) {
      if (f.key === key) isOurFuture = true;
    }
    if (!isOurFuture) return;

    // broker sends only changed fields, so merge
    const tick: FutureTick = { ...(this.ticks.get(key) ?? {}) };
    for (const field of ['bp1', 'sp1', 'h', 'l', 'ap'] as const) {
      const value = Number(feed[field]);
      if (value > 0) tick[field] = value;
    }
    this.ticks.set(key, tick);
  }

  // =====================================================
  // CONFIG CACHE: every 5 seconds
  // =====================================================
  @Interval(5000)
  async refreshConfigs() {
    if (!this.enabled) return;
    try {
      this.configs = await this.autoStradleService.findActive();
    } catch (error) {
      this.logger.error(
        '[AUTOPARAM] refreshConfigs error',
        error?.stack || error,
      );
    }
  }

  // =====================================================
  // CALCULATE + SAVE: at most once per second
  // =====================================================
  @Interval(1000)
  async process() {
    if (!this.enabled || this.isProcessing) return;
    this.isProcessing = true;

    try {
      const now = this.getIST();
      const marketOpen = this.isMarketOpen(now);

      // new day, or market just opened: re-read instruments (rollover / fresh file)
      if (now.date !== this.resolvedDate) {
        this.ticks.clear(); // drop yesterday's high/low/VWAP
        this.resolveFutures();
      } else if (marketOpen && !this.wasMarketOpen) {
        this.resolveFutures();
      }
      this.wasMarketOpen = marketOpen;

      for (const config of this.configs) {
        if (!marketOpen) {
          await this.applyPatch(
            config,
            { amountForLotCalEachLeg: 1 },
            'MARKET_CLOSED',
          );
          continue;
        }
        await this.processConfig(config);
      }
    } catch (error) {
      this.logger.error('[AUTOPARAM] process error', error?.stack || error);
    } finally {
      this.isProcessing = false;
    }
  }

  private async processConfig(config: any) {
    const indexKey = `${config.exchange}|${config.tokenNumber}`;
    const index = INDEXES.find((i) => i.indexKey === indexKey);
    if (!index) return;

    const future = this.futures.get(indexKey);
    if (!future) {
      this.debugLog(
        `nofut-${indexKey}`,
        `${index.name}: no future contract resolved`,
      );
      return;
    }

    const tick = this.ticks.get(future.key);
    const { bp1, sp1, h, l, ap } = tick ?? {};
    if (!bp1 || !sp1 || !h || !l || !ap || sp1 < bp1) {
      this.debugLog(
        `wait-${indexKey}`,
        `${index.name}: waiting for valid tick on ${future.tradingSymbol} (${future.key}) got=${JSON.stringify(tick ?? {})}`,
      );
      return;
    }

    const calc = this.calculate(bp1, sp1, h, l, ap);
    const patch: Record<string, number> = {
      ceAmountMultiplier: calc.ceAmountMultiplier,
      exitRatioCe: calc.exitRatioCe,
      neutralizeTriggerRatioCe: calc.neutralizeTriggerRatioCe,
      neutralizeTriggerRatioPe: calc.neutralizeTriggerRatioPe,
    };

    // amount = 1 is the "market closed" value: don't derive a cap from it
    const amount = Number(config.amountForLotCalEachLeg);
    if (amount > 1) {
      patch.neutralizeMaxInvestment = this.round(
        amount * MAX_INVESTMENT_MULTIPLIER,
      );
    }

    const pct = (v: number) => `${(v * 100).toFixed(3)}%`;
    this.debugLog(
      `calc-${config._id}`,
      `${index.name} ${future.tradingSymbol} | bp1=${bp1} sp1=${sp1} mean=${calc.mean} ` +
        `vwap(ap)=${ap} high=${h} low=${l} | fromVwap=${pct(calc.vwapPct)} ` +
        `fromHigh=${pct(calc.highPct)} fromLow=${pct(calc.lowPct)} | amount=${amount} => ${JSON.stringify(patch)}`,
    );

    await this.applyPatch(config, patch, 'CALC');
  }

  // =====================================================
  // FORMULAS
  // =====================================================
  private calculate(
    bp1: number,
    sp1: number,
    h: number,
    l: number,
    ap: number,
  ): CalcResult {
    const mean = (bp1 + sp1) / 2;
    const vwapPct = (mean - ap) / ap;
    const highPct = (mean - h) / h;
    const lowPct = (mean - l) / l;

    // IF(low% < 0.1%, 1.05, IF(vwap% > 0.25%, 1, 1.05))
    const ceMult = lowPct < 0.001 ? 1.05 : vwapPct > 0.0025 ? 1 : 1.05;
    const extra = Math.max(ceMult - 1, 0);

    return {
      mean: this.round(mean),
      vwapPct,
      highPct,
      lowPct,
      ceAmountMultiplier: ceMult,
      exitRatioCe: this.round(0.25 + extra),
      neutralizeTriggerRatioCe: this.round(0.9 + extra),
      neutralizeTriggerRatioPe: this.round(0.9 - extra),
    };
  }

  // =====================================================
  // SAVE only changed fields, min 1s gap per config
  // =====================================================
  private async applyPatch(
    config: any,
    patch: Record<string, number>,
    reason: string,
  ) {
    const id = String(config._id);
    const changed = Object.fromEntries(
      Object.entries(patch).filter(([key, value]) => config[key] !== value),
    );
    if (!Object.keys(changed).length) return;

    const now = Date.now();
    if (now - (this.lastWriteAt.get(id) ?? 0) < 1000) return;
    this.lastWriteAt.set(id, now);

    const summary = Object.entries(changed)
      .map(([key, value]) => `${key}: ${config[key]} -> ${value}`)
      .join(', ');

    if (this.dryRun) {
      this.debugLog(
        `dry-${id}`,
        `DRY RUN (${reason}) ${config.symbolName} ${summary}`,
      );
      return;
    }

    try {
      await this.autoStradleService.updateAutoParams(id, changed);
      Object.assign(config, changed); // keep memory fresh
      this.logger.log(
        `[AUTOPARAM] UPDATED (${reason}) ${config.symbolName} ${id} | ${summary}`,
      );
    } catch (error) {
      this.logger.error(
        `[AUTOPARAM] update failed for ${id}`,
        error?.stack || error,
      );
    }
  }

  // =====================================================
  // NEAREST FUTURE CONTRACT
  // =====================================================
  private resolveFutures() {
    try {
      const filePath = path.join(
        process.cwd(),
        'data',
        'instrumentinfo',
        'instruments.json',
      );
      const instruments: InstrumentInfo[] = JSON.parse(
        fs.readFileSync(filePath, 'utf-8'),
      );
      const today = this.getIST().date;
      const todayNum = Number(today.replace(/-/g, ''));
      const next = new Map<string, FutureContract>();

      for (const index of INDEXES) {
        const candidates = instruments
          .filter(
            (i: any) =>
              i.exchange === index.futExchange &&
              i.instrument === 'FUTIDX' &&
              index.futSymbols.includes(String(i.symbol).toUpperCase()),
          )
          .map((i: any) => ({
            key: `${i.exchange}|${i.token}`,
            tradingSymbol: String(i.tradingSymbol),
            expiry: String(i.expiry),
            expiryNum: this.parseExpiry(String(i.expiry)),
          }))
          .filter((c) => c.expiryNum >= todayNum) // expiry day still counts
          .sort((a, b) => a.expiryNum - b.expiryNum);

        if (!candidates.length) {
          this.logger.error(
            `[AUTOPARAM] No ${index.futExchange} FUTIDX found for ${index.futSymbols.join('/')}`,
          );
          continue;
        }

        const chosen = candidates[0];
        next.set(index.indexKey, chosen);
        this.logger.log(
          `[AUTOPARAM] ${index.name} future => ${chosen.tradingSymbol} token=${chosen.key} expiry=${chosen.expiry}`,
        );
      }

      this.futures = next;
      this.resolvedDate = today;

      // ask the strategy service to include these in the websocket list
      this.autoStradleService.setExtraSubscriptions(
        [...next.values()].map((f) => f.key),
      );
    } catch (error) {
      // resolvedDate is left unchanged, so it retries on the next cycle
      this.logger.error(
        '[AUTOPARAM] resolveFutures error',
        error?.stack || error,
      );
    }
  }

  // "29-DEC-2026" -> 20261229
  private parseExpiry(expiry: string): number {
    const [dd, mon, yyyy] = expiry.toUpperCase().split('-');
    const month = MONTHS.indexOf(mon) + 1;
    if (!month) return 0;
    return Number(yyyy) * 10000 + month * 100 + Number(dd);
  }

  // =====================================================
  // TIME HELPERS
  // =====================================================
  private getIST(): { date: string; minutes: number; weekday: number } {
    const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000); // IST has no DST
    return {
      date: ist.toISOString().slice(0, 10),
      minutes: ist.getUTCHours() * 60 + ist.getUTCMinutes(),
      weekday: ist.getUTCDay(),
    };
  }

  private isMarketOpen(now: { minutes: number; weekday: number }): boolean {
    if (now.weekday === 0 || now.weekday === 6) return false;
    return now.minutes >= MARKET_OPEN_MIN && now.minutes < MARKET_CLOSE_MIN;
  }

  private round(n: number): number {
    return Number(n.toFixed(4));
  }

  private debugLog(key: string, message: string) {
    if (!this.debug) return;
    const now = Date.now();
    if (now - (this.lastDebugAt.get(key) ?? 0) < 5000) return; // once per 5s
    this.lastDebugAt.set(key, now);
    this.logger.log(`[AUTOPARAM][DEBUG] ${message}`);
  }
}
