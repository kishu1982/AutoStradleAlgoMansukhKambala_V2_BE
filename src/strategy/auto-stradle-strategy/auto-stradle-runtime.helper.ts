import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { AutoStradleStrategyService } from './auto-stradle-strategy.service';
import { AutoStradleDataEntity } from 'src/database/entities/auto-stradle-data.entity';
import { MarketTick } from './interfaces/market-tick-interface';
import { InstrumentInfo } from './interfaces/local-instrumentInfo-interface';
import * as fs from 'fs';
import * as path from 'path';
import { AutoStradleRMSService } from './auto-stradle-rms.service';
import { ExchangeDataService } from '../exchange-data/exchange-data.service';
import { ConfigService } from '@nestjs/config';
import { AutoStradleParamUpdaterService } from './auto-stradle-param-updater.service';

// making it dynamic
interface IndexMasterEntry {
  exchange: string;
  symbol: string;
  token: number;
  roundStep: number; // strike rounding step for this symbol
}

@Injectable()
export class AutoStradleRuntimeHelper implements OnModuleInit {
  private readonly logger = new Logger(AutoStradleRuntimeHelper.name);

  private activeConfigs: AutoStradleDataEntity[] = [];
  private marketDataMap: Map<string, MarketTick> = new Map();
  private instrumentData: InstrumentInfo[] = [];

  private isCronRunning = false; // prevent overlap

  // ATM band: if underlying is within this % of the mround strike, CE & PE share that strike
  private readonly ATM_BAND_PERCENT = 0.05;

  // private readonly indexMaster = [
  //   { exchange: 'NSE', symbol: 'NIFTY', token: 26000 },
  //   { exchange: 'NFO', symbol: 'NIFTY', token: 61093 },
  //   // { exchange: 'NSE', symbol: 'NIFTY 50', token: 26000 },
  //   { exchange: 'NSE', symbol: 'BANKNIFTY', token: 26009 },
  //   { exchange: 'BSE', symbol: 'SENSEX', token: 1 },
  //   { exchange: 'BFO', symbol: 'SENSEX', token: 1144507 },
  // ];

  // making it dynamic
  private indexMaster: IndexMasterEntry[] = [
    { exchange: 'NSE', symbol: 'NIFTY', token: 26000, roundStep: 50 },
    // { exchange: 'NFO', symbol: 'NIFTY', token: 61093, roundStep: 50 },
    { exchange: 'NSE', symbol: 'BANKNIFTY', token: 26009, roundStep: 100 },
    { exchange: 'BSE', symbol: 'SENSEX', token: 1, roundStep: 100 },
    // { exchange: 'BFO', symbol: 'SENSEX', token: 1144507, roundStep: 100 },
  ];

  constructor(
    private readonly autoStradleService: AutoStradleStrategyService,
    private readonly rmsService: AutoStradleRMSService,
    private readonly exchangeDataService: ExchangeDataService, // ⭐ ADD
    private readonly configService: ConfigService, // for getting value of env like max lot cap
    // add to the constructor
    private readonly paramUpdater: AutoStradleParamUpdaterService, // for autoupdate part
  ) {}

  // =====================================================
  // INIT
  // =====================================================
  async onModuleInit() {
    try {
      this.loadInstrumentData();
      await this.refreshActiveConfigs();
    } catch (error) {
      this.logger.error(`onModuleInit error`, error?.stack || error);
    }
  }

  // =====================================================
  // Fetch max cap of lots value
  // =====================================================
  private getMaxLotPerLegAllowed(): number {
    const raw = this.configService.get<string>('MAX_LOT_PER_LEG_ALLOWED', '0');
    const val = Number(raw);
    this.logger.debug(
      `MAX_LOT_PER_LEG_ALLOWED =======>> raw="${raw}" parsed=${val}`,
    ); // ⭐ TEMP
    return Number.isNaN(val) ? 0 : val;
  }

  // =====================================================
  // REFRESH ACTIVE CONFIGS
  // =====================================================
  async refreshActiveConfigs(): Promise<void> {
    try {
      const active = await this.autoStradleService.findActive();
      this.activeConfigs = active;
      this.logger.log(`Loaded ${this.activeConfigs.length} active configs`);
    } catch (error) {
      this.logger.error(`refreshActiveConfigs error`, error?.stack || error);
    }
  }

  // =====================================================
  // WEBSOCKET TICK HANDLER (ONLY CACHE UPDATE)
  // =====================================================
  async handleWebsocketTick(feed: any): Promise<void> {
    try {
      this.updateMarketData(feed);
      // sending data to rms file for live pnl update and Riskmanagement
      this.rmsService.handleTick(feed);
      // cache future ticks for auto-updating CE multiplier, exit ratio, neutralize triggers and max investment
      this.paramUpdater.handleTick(feed);
    } catch (error) {
      this.logger.error(`handleWebsocketTick error`, error?.stack || error);
    }
  }

  // =====================================================
  // UPDATE MARKET CACHE
  // =====================================================
  private updateMarketData(feed: any): void {
    try {
      const exchange = feed?.e;
      const token = feed?.tk;
      if (!exchange || !token) return;

      // this.logger.debug(
      //   `average trade price on feed for Token : ${feed.tk} is : ${feed.ap} HIGH: ${feed.h} LOW : ${feed.l} `,
      // );

      const key = `${exchange}|${token}`;
      let existing = this.marketDataMap.get(key);

      if (!existing) {
        existing = { e: exchange, tk: token } as MarketTick;
      }

      const updated: MarketTick = {
        ...existing,

        t: feed.t ?? existing.t,

        lp: feed.lp !== undefined ? Number(feed.lp) : existing.lp,
        pc: feed.pc !== undefined ? Number(feed.pc) : existing.pc,
        v: feed.v !== undefined ? Number(feed.v) : existing.v,
        o: feed.o !== undefined ? Number(feed.o) : existing.o,
        h: feed.h !== undefined ? Number(feed.h) : existing.h,
        l: feed.l !== undefined ? Number(feed.l) : existing.l,
        c: feed.c !== undefined ? Number(feed.c) : existing.c,
        ap: feed.ap !== undefined ? Number(feed.ap) : existing.ap,
        oi: feed.oi !== undefined ? Number(feed.oi) : existing.oi,
        poi: feed.poi !== undefined ? Number(feed.poi) : existing.poi,
        toi: feed.toi !== undefined ? Number(feed.toi) : existing.toi,
        bq1: feed.bq1 !== undefined ? Number(feed.bq1) : existing.bq1,
        bp1: feed.bp1 !== undefined ? Number(feed.bp1) : existing.bp1,
        sq1: feed.sq1 !== undefined ? Number(feed.sq1) : existing.sq1,
        sp1: feed.sp1 !== undefined ? Number(feed.sp1) : existing.sp1,
      };

      this.marketDataMap.set(key, updated);
    } catch (error) {
      this.logger.error(`updateMarketData error`, error?.stack || error);
    }
  }

  // =====================================================
  // CRON RUNNER (EVERY 2 SECONDS)
  // =====================================================
  // @Cron('*/2 * * * * *')
  @Cron('*/5 * * * * *')
  async runtimeProcessor() {
    if (this.isCronRunning) return;

    this.isCronRunning = true;

    try {
      await this.refreshActiveConfigs();

      for (const config of this.activeConfigs) {
        await this.updateSingleStrategy(config);
      }
    } catch (error) {
      this.logger.error(`runtimeProcessor error`, error?.stack || error);
    } finally {
      this.isCronRunning = false;
    }
  }

  // =====================================================
  // SINGLE STRATEGY UPDATE
  // =====================================================
  private async updateSingleStrategy(config: AutoStradleDataEntity) {
    try {
      const mainKey = `${config.exchange}|${config.tokenNumber}`;
      const mainTick = this.marketDataMap.get(mainKey);

      if (!mainTick?.lp) return;

      const mainLtp = mainTick.lp;
      config.ltp = mainLtp;

      // ⭐ NEW — apply manual future-vs-spot adjustment before strike derivation.
      // Positive or negative, added once here so both CE and PE branch off the
      // same adjusted underlying.
      const underlyingDiff = config.underlyingDifference ?? 0;
      const adjustedUnderlyingPrice = mainLtp + underlyingDiff;

      let isUpdated = false;

      // =====================================================
      // PHASE 1 — resolve strike/instrument/raw qty per leg
      // (no mutation yet — needed so we can compare across legs
      // before deciding on the cap adjustment)
      // =====================================================
      // interface LegComputation {
      //   leg: any;
      //   instrument: InstrumentInfo;
      //   isPositionOpen: boolean;
      //   newToken: string;
      //   newSymbol: string;
      //   legLtpForCalc?: number; // leg.legLtp as it stood BEFORE this tick's update
      //   rawQty?: number;
      // }

      // const computations: LegComputation[] = [];

      // for (const leg of config.legsData || []) {
      //   if (!['NFO', 'BFO', 'MCX'].includes(leg.exch)) continue;

      //   // const otmPercent = Math.abs(config.otmDifference || 0);
      //   // const diff = otmPercent > 0 ? mainLtp * (otmPercent / 100) : 0;
      //   // let strike = leg.optionType === 'PE' ? mainLtp - diff : mainLtp + diff;

      //   const otmPercent = Math.abs(config.otmDifference || 0);
      //   const diff =
      //     otmPercent > 0 ? adjustedUnderlyingPrice * (otmPercent / 100) : 0; // ⭐ was mainLtp
      //   let strike =
      //     leg.optionType === 'PE'
      //       ? adjustedUnderlyingPrice - diff
      //       : adjustedUnderlyingPrice + diff; // ⭐ was mainLtp

      //   const matchedIndex = this.ensureIndexMasterEntry(config);
      //   const roundStep = matchedIndex?.roundStep ?? 100;

      //   strike =
      //     otmPercent > 0
      //       ? this.roundStrike(
      //           strike,
      //           roundStep,
      //           leg.optionType === 'PE' ? 'down' : 'up',
      //         )
      //       : this.roundStrike(strike, roundStep, 'nearest');

      //   const instrument = this.instrumentData.find(
      //     (inst) =>
      //       inst.exchange === leg.exch &&
      //       inst.instrument === leg.instrument &&
      //       inst.optionType === leg.optionType &&
      //       inst.expiry === leg.expiry &&
      //       inst.strikePrice === strike &&
      //       inst.symbol === matchedIndex?.symbol,
      //   );

      //   if (!instrument) continue;

      //   const isPositionOpen = await this.hasOpenPosition(
      //     leg.exch,
      //     leg.tokenNumber,
      //   );

      //   const newToken = String(instrument.token);
      //   const newSymbol = instrument.tradingSymbol;

      //   const effectiveAmount = this.getEffectiveAmountForLeg(config, leg);
      //   const rawQty = this.calculateLegQuantity(
      //     effectiveAmount,
      //     leg.legLtp,
      //     instrument.lotSize,
      //   );

      //   computations.push({
      //     leg,
      //     instrument,
      //     isPositionOpen,
      //     newToken,
      //     newSymbol,
      //     legLtpForCalc: leg.legLtp,
      //     rawQty,
      //   });
      // }

      // new to check lots size based on locked legs
      interface LegComputation {
        leg: any;
        instrument: InstrumentInfo;
        isPositionOpen: boolean;
        newToken: string;
        newSymbol: string;
        legLtpForCalc?: number;
        rawQty?: number;
      }

      const computations: LegComputation[] = [];

      for (const leg of config.legsData || []) {
        if (!['NFO', 'BFO', 'MCX'].includes(leg.exch)) continue;

        const isPositionOpen = await this.hasOpenPosition(
          leg.exch,
          leg.tokenNumber,
        );

        let instrument: InstrumentInfo | undefined;

        if (isPositionOpen) {
          // ⭐ LOCKED: use the instrument that is actually held, never the new ATM
          instrument = this.instrumentData.find(
            (inst) =>
              inst.exchange === leg.exch &&
              String(inst.token) === String(leg.tokenNumber),
          );
          if (!instrument) {
            this.logger.warn(
              `Locked instrument not found for ${leg.exch}|${leg.tokenNumber}`,
            );
            continue;
          }
        } else {
          // existing ATM/OTM strike derivation (unchanged)
          const otmPercent = Math.abs(config.otmDifference || 0);
          const diff =
            otmPercent > 0 ? adjustedUnderlyingPrice * (otmPercent / 100) : 0;
          let strike =
            leg.optionType === 'PE'
              ? adjustedUnderlyingPrice - diff
              : adjustedUnderlyingPrice + diff;

          const matchedIndex = this.ensureIndexMasterEntry(config);
          const roundStep = matchedIndex?.roundStep ?? 100;

          // old logic to keep equal only ce and pe strike price when underlying is within 0.05% of the mround strike
          // strike =
          //   otmPercent > 0
          //     ? this.roundStrike(
          //         strike,
          //         roundStep,
          //         leg.optionType === 'PE' ? 'down' : 'up',
          //       )
          //     : this.roundStrike(strike, roundStep, 'nearest');

          /*
Checking your examples (NIFTY, step 50)
Underlying	mround	Band (±)	Result
24440	24450	12.225	diff 10 is inside the band, so CE = PE = 24450
24425	24450	12.225	diff 25 is outside the band, so CE = 24450, PE = 24400
24470	24450	12.225	diff 20 is outside the band, so CE = 24500, PE = 24450
*/

          strike =
            otmPercent > 0
              ? this.roundStrike(
                  strike,
                  roundStep,
                  leg.optionType === 'PE' ? 'down' : 'up',
                )
              : this.getZeroOtmStrike(
                  adjustedUnderlyingPrice, // already includes underlyingDifference
                  roundStep,
                  leg.optionType,
                );

          instrument = this.instrumentData.find(
            (inst) =>
              inst.exchange === leg.exch &&
              inst.instrument === leg.instrument &&
              inst.optionType === leg.optionType &&
              inst.expiry === leg.expiry &&
              inst.strikePrice === strike &&
              inst.symbol === matchedIndex?.symbol,
          );
          if (!instrument) continue;
        }

        const newToken = String(instrument.token);
        const newSymbol = instrument.tradingSymbol;

        // ⭐ price from THIS instrument's own tick (fresh, not last tick's value)
        const legTick = this.marketDataMap.get(
          `${leg.exch}|${instrument.token}`,
        );
        const freshLtp = legTick
          ? leg.side === 'BUY'
            ? (legTick.sp1 ?? legTick.lp)
            : (legTick.bp1 ?? legTick.lp)
          : leg.legLtp;

        const effectiveAmount = this.getEffectiveAmountForLeg(config, leg);
        const rawQty = this.calculateLegQuantity(
          effectiveAmount,
          freshLtp,
          instrument.lotSize,
        );
        this.logger.debug(
          `${leg.optionType} locked=${isPositionOpen} tok=${instrument.token} ltp=${freshLtp} amt=${effectiveAmount} lot=${instrument.lotSize} raw=${rawQty}`,
        );

        computations.push({
          leg,
          instrument,
          isPositionOpen,
          newToken,
          newSymbol,
          legLtpForCalc: freshLtp,
          rawQty,
        });
      }

      // =====================================================
      // PHASE 2 — apply maxLotPerLegAllowed cap across all legs
      // =====================================================
      const maxLotPerLegAllowed = this.getMaxLotPerLegAllowed();
      // this.logger.debug(
      //   'max lot cap data from env  ==============>> ',
      //   maxLotPerLegAllowed,
      // );
      const finalQtyMap = new Map<any, number | undefined>();
      computations.forEach((c) => finalQtyMap.set(c.leg, c.rawQty));

      if (maxLotPerLegAllowed > 0) {
        // find the leg driving the breach (largest raw qty)
        let breaching: LegComputation | undefined;
        for (const c of computations) {
          if (typeof c.rawQty !== 'number') continue;
          if (!breaching || c.rawQty > (breaching.rawQty ?? -Infinity)) {
            breaching = c;
          }
        }

        if (breaching && (breaching.rawQty ?? 0) > maxLotPerLegAllowed) {
          // amount that would produce EXACTLY maxLotPerLegAllowed lots
          // for the leg that breached the cap
          const cappedAmount =
            maxLotPerLegAllowed *
            (breaching.instrument.lotSize ?? 0) *
            (breaching.legLtpForCalc ?? 0);

          if (cappedAmount > 0) {
            // re-derive EVERY leg's quantity from this same amount,
            // preserving the price-based ratio between legs
            for (const c of computations) {
              const adjustedQty = this.calculateLegQuantity(
                cappedAmount,
                c.legLtpForCalc,
                c.instrument.lotSize,
              );

              // safety net in case rounding still pushes a leg over
              const safeQty =
                typeof adjustedQty === 'number'
                  ? Math.min(adjustedQty, maxLotPerLegAllowed)
                  : adjustedQty;

              finalQtyMap.set(c.leg, safeQty);
            }

            this.logger.debug(
              `maxLotPerLegAllowed(${maxLotPerLegAllowed}) breached on ${breaching.newSymbol} ` +
                `for ${config.strategyName} — rescaled all legs using implied amount ${cappedAmount.toFixed(2)}`,
            );
          }
        }
      }

      // =====================================================
      // PHASE 3 — commit computed values back onto the legs
      // =====================================================
      for (const c of computations) {
        // const { leg, instrument, isPositionOpen, newToken, newSymbol } = c;
        const { leg, isPositionOpen, newToken, newSymbol } = c;

        if (!isPositionOpen) {
          if (leg.tokenNumber !== newToken || leg.tradingSymbol !== newSymbol) {
            leg.tokenNumber = newToken;
            leg.tradingSymbol = newSymbol;
            isUpdated = true;
          }
        } else {
          this.logger.debug(
            `Strike locked for ${leg.tradingSymbol} — position already open.`,
          );
        }

        const calculatedQty = finalQtyMap.get(leg);
        if (calculatedQty !== undefined && leg.quantityLots !== calculatedQty) {
          leg.quantityLots = calculatedQty;
          isUpdated = true;
        }

        // const legKey = `${leg.exch}|${instrument.token}`;
        // const legTick = this.marketDataMap.get(legKey);
        // if (legTick) {
        //   leg.legLtp =
        //     leg.side === 'BUY'
        //       ? (legTick.sp1 ?? legTick.lp ?? undefined)
        //       : (legTick.bp1 ?? legTick.lp ?? undefined);
        // }
        if (c.legLtpForCalc !== undefined && leg.legLtp !== c.legLtpForCalc) {
          leg.legLtp = c.legLtpForCalc;
        }

        isUpdated = true; // preserved from your original code
      }

      const prevRatios = config.legsData.map((l) => l.ratio);
      this.calculateLegRatios(config.legsData);
      const ratiosChanged = config.legsData.some(
        (l, i) => l.ratio !== prevRatios[i],
      );
      if (ratiosChanged) isUpdated = true;

      if (isUpdated) {
        await this.autoStradleService.update(
          config._id.toString(),
          { ltp: config.ltp, legsData: config.legsData } as any,
          'CRON',
        );
      }
    } catch (error) {
      this.logger.error(`updateSingleStrategy error`, error?.stack || error);
    }
  }
  // old working properly without cap of max lots
  // private async updateSingleStrategy(config: AutoStradleDataEntity) {
  //   try {
  //     const mainKey = `${config.exchange}|${config.tokenNumber}`;
  //     const mainTick = this.marketDataMap.get(mainKey);

  //     // this.logger.debug(
  //     //   `Main LTP for ${config.strategyName}: Symbol/token ${mainKey} ${mainTick?.lp} and updated Main LTP in config: ${config.ltp}`,
  //     // );

  //     if (!mainTick?.lp) return;

  //     const mainLtp = mainTick.lp;
  //     config.ltp = mainLtp;

  //     // this.logger.debug(
  //     //   `Main LTP for ${config.strategyName}: Symbol/token ${mainKey} ${mainTick?.lp} and updated Main LTP in config: ${config.ltp}`,
  //     // );

  //     let isUpdated = false;

  //     for (const leg of config.legsData || []) {
  //       if (!['NFO', 'BFO', 'MCX'].includes(leg.exch)) continue;

  //       // const diff = mainLtp * (config.otmDifference / 100);
  //       // let strike = leg.optionType === 'PE' ? mainLtp - diff : mainLtp + diff;

  //       // ⭐ FIX: always use a positive offset percentage so direction
  //       // is never accidentally flipped by a negative otmDifference value
  //       const otmPercent = Math.abs(config.otmDifference || 0);
  //       const diff = otmPercent > 0 ? mainLtp * (otmPercent / 100) : 0;

  //       // ⭐ PE is ALWAYS below main LTP, CE is ALWAYS above main LTP
  //       // when otmDifference > 0. When otmDifference is 0, both sit at ATM.
  //       let strike = leg.optionType === 'PE' ? mainLtp - diff : mainLtp + diff;

  //       // const isIndexToken = this.indexMaster.some(
  //       //   (i) => i.token.toString() === config.tokenNumber,
  //       // );
  //       // // const isIndexToken = this.indexMaster.some(
  //       // //   (i) => Number(i.token) === Number(config.tokenNumber),
  //       // // );

  //       // const roundStep = isIndexToken ? 50 : 100; // round step for index tokens is 50 NSE, for others is 100

  //       // find the specific index entry that matches this config's token (and exchange, to avoid collisions)
  //       // const matchedIndex = this.indexMaster.find(
  //       //   (i) =>
  //       //     i.token.toString() === config.tokenNumber &&
  //       //     i.exchange === config.exchange,
  //       // );

  //       // // round step is 50 only for NIFTY, 100 for everything else (BANKNIFTY, SENSEX, non-index)
  //       // const roundStep = matchedIndex?.symbol === 'NIFTY' ? 50 : 100;

  //       // find (or auto-create) the specific index entry that matches this config's token+exchange
  //       const matchedIndex = this.ensureIndexMasterEntry(config);

  //       const roundStep = matchedIndex?.roundStep ?? 100; // fallback if entry couldn't be created
  //       //const roundStep = isIndexToken ? 100 : 100;
  //       // strike = this.roundStrike(strike, roundStep);
  //       strike =
  //         otmPercent > 0
  //           ? this.roundStrike(
  //               strike,
  //               roundStep,
  //               leg.optionType === 'PE' ? 'down' : 'up',
  //             )
  //           : this.roundStrike(strike, roundStep, 'nearest'); // ATM when otm is 0

  //       // this.logger.debug(
  //       //   `Leg ${leg.tradingSymbol} | mainLtp=${mainLtp} | otmPercent=${otmPercent} | diff=${diff} | strike=${strike}`,
  //       // );

  //       const instrument = this.instrumentData.find(
  //         (inst) =>
  //           inst.exchange === leg.exch &&
  //           inst.instrument === leg.instrument &&
  //           inst.optionType === leg.optionType &&
  //           inst.expiry === leg.expiry &&
  //           inst.strikePrice === strike &&
  //           // inst.symbol ===
  //           //   this.indexMaster.find(
  //           //     (i) => i.token.toString() === config.tokenNumber,
  //           //   )?.symbol, // Match symbol from index master
  //           inst.symbol === matchedIndex?.symbol, // trying with this
  //         // inst.symbol === config.symbolName,
  //       );

  //       if (!instrument) continue;

  //       // this.logger.debug(
  //       //   `Leg ${leg.tradingSymbol} | Found instrument: ${instrument.tradingSymbol} | token=${instrument.token}`,
  //       // );

  //       // leg.tokenNumber = String(instrument.token);
  //       // leg.tradingSymbol = instrument.tradingSymbol;
  //       // =====================================================
  //       // LOCK STRIKE IF POSITION ALREADY OPEN
  //       // =====================================================

  //       const isPositionOpen = await this.hasOpenPosition(
  //         leg.exch,
  //         leg.tokenNumber,
  //       );

  //       if (!isPositionOpen) {
  //         const newToken = String(instrument.token);
  //         const newSymbol = instrument.tradingSymbol;

  //         // leg.tokenNumber = String(instrument.token);
  //         // leg.tradingSymbol = instrument.tradingSymbol;
  //         if (leg.tokenNumber !== newToken || leg.tradingSymbol !== newSymbol) {
  //           leg.tokenNumber = newToken;
  //           leg.tradingSymbol = newSymbol;
  //           isUpdated = true; // ⭐ only true on real change
  //         }
  //       } else {
  //         this.logger.debug(
  //           `Strike locked for ${leg.tradingSymbol} — position already open.`,
  //         );
  //       }

  //       // ⭐ CALCULATE QUANTITY
  //       // const calculatedQty = this.calculateLegQuantity(
  //       //   config.amountForLotCalEachLeg,
  //       //   leg.legLtp,
  //       //   instrument.lotSize,
  //       // );
  //       // ⭐ APPLY CE/PE AMOUNT MULTIPLIER BEFORE LOT CALCULATION
  //       const effectiveAmount = this.getEffectiveAmountForLeg(config, leg);

  //       // ⭐ CALCULATE QUANTITY
  //       const calculatedQty = this.calculateLegQuantity(
  //         effectiveAmount,
  //         leg.legLtp,
  //         instrument.lotSize,
  //       );

  //       // if (calculatedQty !== undefined) {
  //       //   leg.quantityLots = calculatedQty;
  //       // }
  //       if (calculatedQty !== undefined && leg.quantityLots !== calculatedQty) {
  //         leg.quantityLots = calculatedQty;
  //         isUpdated = true; // ⭐ only true on real change
  //       }

  //       // run ratio calc, then check if ratios actually changed vs previous
  //       const prevRatios = config.legsData.map((l) => l.ratio);
  //       // ⭐ AFTER updating quantities for all legs adding ratio calculation based on quantity
  //       this.calculateLegRatios(config.legsData);

  //       const ratiosChanged = config.legsData.some(
  //         (l, i) => l.ratio !== prevRatios[i],
  //       );
  //       if (ratiosChanged) isUpdated = true;
  //       // completed comarison of data with previous data and updated the ratio if changed

  //       const legKey = `${leg.exch}|${instrument.token}`;
  //       const legTick = this.marketDataMap.get(legKey);

  //       // this.logger.debug(`Leg ${leg.tradingSymbol} LTP: ${legTick?.lp}`);

  //       if (legTick) {
  //         leg.legLtp =
  //           leg.side === 'BUY'
  //             ? (legTick.sp1 ?? legTick.lp ?? undefined)
  //             : (legTick.bp1 ?? legTick.lp ?? undefined);
  //       }
  //       // temporarily changing
  //       isUpdated = true;
  //     }

  //     if (isUpdated) {
  //       // this.logger.debug(
  //       //   `config data sending for update is : ${JSON.stringify(config)}`,
  //       // );
  //       await this.autoStradleService.update(
  //         config._id.toString(),
  //         // config as any,
  //         { ltp: config.ltp, legsData: config.legsData } as any, // (from your earlier fix)
  //         'CRON', // ⭐ NEW — tag this as cron-originated so it respects the lock
  //       );
  //     }
  //   } catch (error) {
  //     this.logger.error(`updateSingleStrategy error`, error?.stack || error);
  //   }
  // }

  // =====================================================
  // ROUND STRIKE
  // =====================================================
  // private roundStrike(value: number, step: number): number {
  //   try {
  //     return Math.round(value / step) * step;
  //   } catch {
  //     return value;
  //   }
  // }
  private roundStrike(
    value: number,
    step: number,
    direction: 'down' | 'up' | 'nearest' = 'nearest',
  ): number {
    try {
      if (direction === 'down') return Math.floor(value / step) * step;
      if (direction === 'up') return Math.ceil(value / step) * step;
      return Math.round(value / step) * step;
    } catch {
      return value;
    }
  }

  // =====================================================
  // LOAD INSTRUMENT MASTER
  // =====================================================
  private loadInstrumentData(): void {
    try {
      const filePath = path.join(
        process.cwd(),
        'data',
        'instrumentinfo',
        'instruments.json',
      );

      const fileContent = fs.readFileSync(filePath, 'utf-8');
      this.instrumentData = JSON.parse(fileContent);

      this.logger.log(`Loaded ${this.instrumentData.length} instruments`);
    } catch (error) {
      this.logger.error(`loadInstrumentData error`, error?.stack || error);
    }
  }

  // =====================================================
  // calculate leg quantity based on amount, legLtp and lot size
  // =====================================================
  private calculateLegQuantity(
    amount: number,
    legLtp?: number,
    lotSize?: number,
  ): number | undefined {
    try {
      if (!amount || !legLtp || !lotSize) {
        return undefined;
      }

      const rawQty = amount / (lotSize * legLtp);

      const integerPart = Math.floor(rawQty);
      const decimalPart = rawQty - integerPart;

      if (decimalPart > 0.5) {
        return integerPart + 1;
      }

      return integerPart;
    } catch (error) {
      this.logger.error(`calculateLegQuantity error`, error?.stack || error);

      return undefined;
    }
  }

  // =====================================================
  // GET EFFECTIVE AMOUNT FOR LEG BASED ON CE/PE MULTIPLIER
  // =====================================================

  // with vwap trigger
  // private getEffectiveAmountForLeg(
  //   config: AutoStradleDataEntity,
  //   leg: any,
  // ): number {
  //   try {
  //     const baseAmount = config.amountForLotCalEachLeg;
  //     if (!baseAmount) return baseAmount;

  //     const withinTriggerBandUseOne = this.shouldForceMultiplierToOne(config);

  //     const ceMultiplier = withinTriggerBandUseOne
  //       ? 1
  //       : (config.ceAmountMultiplier ?? 1);
  //     const peMultiplier = withinTriggerBandUseOne
  //       ? 1
  //       : (config.peAmountMultiplier ?? 1);

  //     const multiplier =
  //       leg.optionType === 'CE'
  //         ? ceMultiplier
  //         : leg.optionType === 'PE'
  //           ? peMultiplier
  //           : 1;

  //     return baseAmount * multiplier;
  //   } catch (error) {
  //     this.logger.error(
  //       `getEffectiveAmountForLeg error`,
  //       error?.stack || error,
  //     );
  //     return config.amountForLotCalEachLeg;
  //   }
  // }

  // without vwap trigger
  private getEffectiveAmountForLeg(
    config: AutoStradleDataEntity,
    leg: any,
  ): number {
    try {
      const baseAmount = config.amountForLotCalEachLeg;
      if (!baseAmount) return baseAmount;

      const multiplier =
        leg.optionType === 'CE'
          ? (config.ceAmountMultiplier ?? 1)
          : leg.optionType === 'PE'
            ? (config.peAmountMultiplier ?? 1)
            : 1;

      return baseAmount * multiplier;
    } catch (error) {
      this.logger.error(
        `getEffectiveAmountForLeg error`,
        error?.stack || error,
      );
      return config.amountForLotCalEachLeg;
    }
  }

  // =====================================================
  // VWAP TRIGGER BAND CHECK
  // Returns true when the underlying is INSIDE the vwap±trigger% band,
  // meaning both multipliers should be forced to 1 instead of the
  // configured ceAmountMultiplier/peAmountMultiplier.
  // If vwap or the trigger % aren't set, the feature is a no-op and the
  // configured multipliers are always used (existing behavior preserved).
  // =====================================================
  // private shouldForceMultiplierToOne(config: AutoStradleDataEntity): boolean {
  //   const vwap = config.vwapValue;
  //   const triggerPct = config.vwapTriggerPercentage ?? 0.5;
  //   const underlyingLtp = config.ltp;

  //   if (!vwap || !triggerPct || underlyingLtp === undefined) {
  //     return false; // feature not configured — behave exactly as before
  //   }

  //   const triggerAmount = vwap * (triggerPct / 100);
  //   const upperBound = vwap + triggerAmount;
  //   const lowerBound = vwap - triggerAmount;

  //   const isOutsideBand =
  //     underlyingLtp > upperBound || underlyingLtp < lowerBound;

  //   return !isOutsideBand; // outside band → use configured multipliers; inside → force 1
  // }

  // =====================================================
  // CALCULATE LEG RATIOS BASED ON QUANTITIES
  // =====================================================
  private calculateLegRatios(legs: any[]): void {
    try {
      if (!legs || legs.length < 2) return;

      const quantities = legs.map((l) => l.quantityLots);

      if (quantities.some((q) => typeof q !== 'number')) return;

      // ===============================
      // STEP 1: GCD reduce
      // ===============================

      let currentGcd = quantities[0];

      for (let i = 1; i < quantities.length; i++) {
        currentGcd = this.gcd(currentGcd, quantities[i]);
      }

      let ratios = quantities.map((q) => q / currentGcd);

      // ===============================
      // STEP 2: normalize to single digit
      // ===============================

      const maxRatio = Math.max(...ratios);

      if (maxRatio > 9) {
        const scaleFactor = Math.ceil(maxRatio / 9);

        ratios = ratios.map((r) => Math.floor(r / scaleFactor));
      }

      // ===============================
      // STEP 3: ensure minimum = 1
      // ===============================

      ratios = ratios.map((r) => (r < 1 ? 1 : r));

      // ===============================
      // assign back
      // ===============================

      legs.forEach((leg, index) => {
        leg.ratio = ratios[index];
      });
    } catch (error) {
      this.logger.error(`calculateLegRatios error`, error?.stack || error);
    }
  }

  // =====================================================
  // CALCULATE GCD (for ratio reduction)
  // =====================================================
  private gcd(a: number, b: number): number {
    while (b !== 0) {
      const temp = b;
      b = a % b;
      a = temp;
    }
    return a;
  }

  // =====================================================
  // CHECK IF POSITION IS OPEN FOR TOKEN
  // =====================================================
  private async hasOpenPosition(
    exchange?: string,
    token?: string,
  ): Promise<boolean> {
    try {
      if (!exchange || !token) return false;

      const netPositions = await this.exchangeDataService.getNetPositions();

      if (!Array.isArray(netPositions)) return false;

      const normalizedToken = String(token).trim();
      const normalizedExchange = String(exchange).trim().toUpperCase();

      return netPositions.some((p: any) => {
        const pToken = String(p.token ?? '').trim();
        const pExchange = String(p.raw?.exch ?? '')
          .trim()
          .toUpperCase();
        const netQty = Number(p.raw?.netqty ?? 0);

        return (
          pToken === normalizedToken &&
          pExchange === normalizedExchange &&
          netQty !== 0
        );
      });
    } catch (error) {
      this.logger.error(`hasOpenPosition error`, error?.stack || error);
      return false;
    }
  }

  // =====================================================
  // ENSURE INDEX MASTER HAS ENTRY FOR THIS CONFIG'S UNDERLYING
  // =====================================================
  private ensureIndexMasterEntry(
    config: AutoStradleDataEntity,
  ): IndexMasterEntry | undefined {
    try {
      if (!config.exchange || !config.tokenNumber || !config.symbolName) {
        this.logger.warn(
          `Cannot auto-register index master entry — missing exchange/tokenNumber/symbolName on config ${config._id}`,
        );
        return undefined;
      }

      const tokenNum = Number(config.tokenNumber);
      if (Number.isNaN(tokenNum)) return undefined;

      let existing = this.indexMaster.find(
        (i) => i.token === tokenNum && i.exchange === config.exchange,
      );

      if (existing) return existing;

      // Not found — auto-register a new entry from the config
      const roundStep = this.inferRoundStep(config.symbolName);

      existing = {
        exchange: config.exchange,
        symbol: config.symbolName,
        token: tokenNum,
        roundStep,
      };

      this.indexMaster.push(existing);

      this.logger.log(
        `Auto-registered new index master entry: ${JSON.stringify(existing)}`,
      );

      return existing;
    } catch (error) {
      this.logger.error(`ensureIndexMasterEntry error`, error?.stack || error);
      return undefined;
    }
  }

  // =====================================================
  // INFER ROUND STEP FOR A NEW/UNKNOWN SYMBOL
  // =====================================================
  private inferRoundStep(symbolName: string): number {
    const upper = (symbolName || '').toUpperCase().trim();

    // exact-match known symbols first — avoids "BANKNIFTY" matching a loose NIFTY substring check
    if (upper === 'NIFTY' || upper === 'NIFTY 50') return 50;
    if (upper === 'FINNIFTY' || upper === 'MIDCPNIFTY') return 50;

    // default for BANKNIFTY, SENSEX, and any other/unknown symbol
    return 100;
  }

  // get automatic update of strike price based on underlying price and step size
  private getZeroOtmStrike(
    underlying: number,
    step: number,
    optionType: string,
  ): number {
    const mround = this.roundStrike(underlying, step, 'nearest');
    const band = mround * (this.ATM_BAND_PERCENT / 100); // e.g. 24450 * 0.05% = 12.225

    // inside band -> both legs on the mround strike
    if (Math.abs(underlying - mround) <= band) return mround;

    // outside band -> PE nearest strike below, CE nearest strike above
    return optionType === 'PE'
      ? this.roundStrike(underlying, step, 'down')
      : this.roundStrike(underlying, step, 'up');
  }
}
