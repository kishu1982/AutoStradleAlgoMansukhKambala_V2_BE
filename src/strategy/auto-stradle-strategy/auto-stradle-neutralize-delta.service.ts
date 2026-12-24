import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { ConfigService } from '@nestjs/config';
import { AutoStradleStrategyService } from './auto-stradle-strategy.service';
import { AutoStradleExecutionService } from './auto-stradle-execution.service';
import { ExchangeDataService } from '../exchange-data/exchange-data.service';
import { AutoStradleDataEntity } from 'src/database/entities/auto-stradle-data.entity';

interface RunningLeg {
  leg: any;
  lotSize: number;
  livePrice: number;
  liveValue: number;
  valueRatio: number; // from the RMS json
  underlyingPrice: number; // for adding in message
}

@Injectable()
export class AutoStradleNeutralizeDeltaService {
  private readonly logger = new Logger(AutoStradleNeutralizeDeltaService.name);

  private isRunning = false;
  private lastCheckAt = new Map<string, number>();
  private lastOrderAt = new Map<string, number>();
  private readonly MIN_GAP_AFTER_ORDER_MS = 8000; // JSON must refresh after a fill
  private readonly MAX_JSON_AGE_MS = 20000; // ignore stale RMS data

  private readonly TRIGGERED_LEG_MULTIPLIER = 2; // triggered leg = lots * 2, other leg = lots * 1

  constructor(
    private readonly strategyService: AutoStradleStrategyService,
    private readonly executionService: AutoStradleExecutionService,
    private readonly exchangeDataService: ExchangeDataService,
    private readonly configService: ConfigService,
  ) {}

  @Cron(CronExpression.EVERY_SECOND)
  async scheduledRun(): Promise<void> {
    if (this.isRunning) return;
    if (!this.isGloballyEnabled()) return;
    if (!this.isMarketOpenIST()) return;

    this.isRunning = true;
    try {
      const configs = await this.strategyService.findActive();
      for (const config of configs) {
        if (!config.neutralizeDeltaEnabled) continue;

        const id = config._id.toString();
        const intervalMs = (config.neutralizeCheckIntervalSec ?? 10) * 1000;
        if (Date.now() - (this.lastCheckAt.get(id) ?? 0) < intervalMs) continue;
        this.lastCheckAt.set(id, Date.now());

        await this.processConfig(config);
      }
    } catch (err: any) {
      this.logger.error('scheduledRun error', err?.stack || err);
    } finally {
      this.isRunning = false;
    }
  }

  // condition with weaker leg side
  // private async processConfig(config: AutoStradleDataEntity): Promise<void> {
  //   const id = config._id.toString();
  //   const tag = `[ND ${config.strategyName}]`;

  //   if (this.executionService.isExecutionRunning(config)) {
  //     this.logger.debug(`${tag} skip: entry execution still running`);
  //     return;
  //   }
  //   if (
  //     Date.now() - (this.lastOrderAt.get(id) ?? 0) <
  //     this.MIN_GAP_AFTER_ORDER_MS
  //   ) {
  //     this.logger.debug(`${tag} skip: waiting after last neutralize order`);
  //     return;
  //   }

  //   // 1) running legs from RMS json
  //   const running = await this.getRunningLegsFromJson(config, tag);
  //   if (!running) return; // reason already logged

  //   const [a, b] = running;
  //   const weak = a.liveValue <= b.liveValue ? a : b;
  //   const strong = weak === a ? b : a;
  //   if (strong.liveValue <= 0) {
  //     this.logger.debug(`${tag} skip: strong leg liveValue <= 0`);
  //     return;
  //   }

  //   // 2) live ratio (<= 1) == smaller valueRatio in json
  //   const ratio = weak.liveValue / strong.liveValue;

  //   // 3) trigger
  //   const triggerValue = config.neutralizeTriggerRatio ?? 0.91;
  //   const direction = config.neutralizeTriggerDirection ?? 'BELOW';
  //   const triggered =
  //     direction === 'BELOW' ? ratio < triggerValue : ratio > triggerValue;

  //   this.logger.debug(
  //     `${tag} ratio=${ratio.toFixed(3)} (${direction} ${triggerValue}) triggered=${triggered} ` +
  //       `weak=${weak.leg.tradingSymbol}:${weak.liveValue.toFixed(0)} strong=${strong.leg.tradingSymbol}:${strong.liveValue.toFixed(0)}`,
  //   );
  //   if (!triggered) return;

  //   // 4) qty = lot size * lots per trade
  //   const lots = config.neutralizeLotsPerTrade ?? 1;
  //   const qty = weak.lotSize * lots;
  //   if (qty <= 0) {
  //     this.logger.warn(
  //       `${tag} skip: qty<=0 (lotSize=${weak.lotSize}, lots=${lots})`,
  //     );
  //     return;
  //   }

  //   // 5) max live investment guard
  //   // const maxInvest = config.neutralizeMaxInvestment ?? 150000;
  //   // const totalLive = weak.liveValue + strong.liveValue;
  //   // const projected = totalLive + qty * weak.livePrice;
  //   // if (projected > maxInvest) {
  //   //   this.logger.warn(
  //   //     `${tag} TRIGGERED but max investment reached: live=${totalLive.toFixed(0)} ` +
  //   //       `projected=${projected.toFixed(0)} max=${maxInvest} - skipping`,
  //   //   );
  //   //   return;
  //   // }
  //   // 5) max live investment guard - per leg (only the leg being added to)
  //   const maxInvest = config.neutralizeMaxInvestment ?? 150000;
  //   const legLive = weak.liveValue;
  //   const projectedLeg = legLive + qty * weak.livePrice;
  //   if (projectedLeg > maxInvest) {
  //     this.logger.warn(
  //       `${tag} TRIGGERED but leg cap reached on ${weak.leg.tradingSymbol}: ` +
  //         `legLive=${legLive.toFixed(0)} projected=${projectedLeg.toFixed(0)} max=${maxInvest} - skipping`,
  //     );
  //     return;
  //   }

  //   // 6) one IOC order on the weak leg (same symbol / exchange / side)
  //   const remarks = `NEUTRALIZED DELTA r=${ratio.toFixed(3)} ${direction} ${triggerValue}`;
  //   // this.logger.warn(
  //   //   `${tag} placing ${weak.leg.side} ${qty} ${weak.leg.tradingSymbol} | ${remarks} | ` +
  //   //     `livePrice=${weak.livePrice} totalLive=${totalLive.toFixed(0)}`,
  //   // );
  //   this.logger.warn(
  //     `${tag} placing ${weak.leg.side} ${qty} ${weak.leg.tradingSymbol} | ${remarks} | ` +
  //       `livePrice=${weak.livePrice} legLive=${legLive.toFixed(0)}`,
  //   );

  //   this.lastOrderAt.set(id, Date.now());
  //   const res = await this.executionService.placeSingleLegIoc(
  //     config,
  //     weak.leg,
  //     qty,
  //     remarks,
  //   );
  //   this.logger.debug(`${tag} order response: ${JSON.stringify(res)}`);
  // }

  // conditions with stronger leg side.
  private async processConfig(config: AutoStradleDataEntity): Promise<void> {
    const id = config._id.toString();
    const tag = `[ND ${config.strategyName}]`;

    if (this.executionService.isExecutionRunning(config)) {
      this.logger.debug(`${tag} skip: entry execution still running`);
      return;
    }
    if (
      Date.now() - (this.lastOrderAt.get(id) ?? 0) <
      this.MIN_GAP_AFTER_ORDER_MS
    ) {
      this.logger.debug(`${tag} skip: waiting after last neutralize order`);
      return;
    }

    // 1) running legs from RMS json
    const running = await this.getRunningLegsFromJson(config, tag);
    if (!running) return; // reason already logged

    const [a, b] = running;
    if (a.liveValue <= 0 || b.liveValue <= 0) {
      this.logger.debug(`${tag} skip: a leg liveValue <= 0`);
      return;
    }

    // 2) per-leg live ratio = this leg liveValue / other leg liveValue
    //    (same as "valueRatio" in the json)
    // const ratioA = a.liveValue / b.liveValue;
    // const ratioB = b.liveValue / a.liveValue;
    // use the json valueRatio when present, fall back to our own calculation
    // ratio = leg liveValue / mean of both legs' liveValue
    // (not using json valueRatio, so the trade decision always uses this formula)
    const meanValue = (a.liveValue + b.liveValue) / 2;
    const ratioA = a.liveValue / meanValue;
    const ratioB = b.liveValue / meanValue;

    // 3) trigger: each leg is checked against ITS OWN trigger (CE / PE)
    const direction = config.neutralizeTriggerDirection ?? 'BELOW';
    const legacyTrigger = config.neutralizeTriggerRatio ?? 0.91; // fallback
    const triggerCe = config.neutralizeTriggerRatioCe ?? legacyTrigger;
    const triggerPe = config.neutralizeTriggerRatioPe ?? legacyTrigger;

    const triggerFor = (rl: RunningLeg): number =>
      rl.leg.optionType === 'CE'
        ? triggerCe
        : rl.leg.optionType === 'PE'
          ? triggerPe
          : legacyTrigger;

    const isHit = (r: number, t: number) =>
      direction === 'BELOW' ? r < t : r > t;

    const evaluated = [
      { rl: a, ratio: ratioA, trigger: triggerFor(a) },
      { rl: b, ratio: ratioB, trigger: triggerFor(b) },
    ];

    this.logger.warn(
      `${tag} ` +
        evaluated
          .map(
            (e) =>
              `${e.rl.leg.optionType} ${e.rl.leg.tradingSymbol} ratio=${e.ratio.toFixed(3)} trig=${e.trigger}`,
          )
          .join(' | ') +
        ` | ${direction}`,
    );

    const candidates = evaluated.filter((e) => isHit(e.ratio, e.trigger));
    if (!candidates.length) return; // not triggered

    // if both legs breach in the same cycle, take the one that is further past its trigger
    candidates.sort(
      (x, y) => Math.abs(y.ratio - y.trigger) - Math.abs(x.ratio - x.trigger),
    );
    const target = candidates[0].rl;
    const ratio = candidates[0].ratio;
    const triggerValue = candidates[0].trigger; // used below in the remarks

    //   // 4) qty = lot size * lots per trade
    //   const lots = config.neutralizeLotsPerTrade ?? 1;
    //   const qty = target.lotSize * lots;
    //   if (qty <= 0) {
    //     this.logger.warn(
    //       `${tag} skip: qty<=0 (lotSize=${target.lotSize}, lots=${lots})`,
    //     );
    //     return;
    //   }

    //   // 5) max live investment guard - per leg (only the leg being added to)
    //   const maxInvest = config.neutralizeMaxInvestment ?? 150000;
    //   const legLive = target.liveValue;
    //   const projectedLeg = legLive + qty * target.livePrice;
    //   if (projectedLeg > maxInvest) {
    //     this.logger.warn(
    //       `${tag} TRIGGERED but leg cap reached on ${target.leg.tradingSymbol}: ` +
    //         `legLive=${legLive.toFixed(0)} projected=${projectedLeg.toFixed(0)} max=${maxInvest} - skipping`,
    //     );
    //     return;
    //   }

    //   // 6) one IOC order on the triggered leg (same symbol / exchange / side)
    //   // const remarks = `NEUTRALIZED DELTA r=${ratio.toFixed(3)} ${direction} ${triggerValue}`;
    //   const remarks = `NEUTRALIZED DELTA ${target.leg.optionType} r=${ratio.toFixed(3)} ${direction} ${triggerValue}`;

    //   this.logger.warn(
    //     `${tag} placing ${target.leg.side} ${qty} ${target.leg.tradingSymbol} | ${remarks} | ` +
    //       `livePrice=${target.livePrice} legLive=${legLive.toFixed(0)}`,
    //   );

    //   this.lastOrderAt.set(id, Date.now());
    //   // const res = await this.executionService.placeSingleLegIoc(
    //   //   config,
    //   //   target.leg,
    //   //   qty,
    //   //   remarks,
    //   // );
    //   // this.logger.debug(`${tag} order response: ${JSON.stringify(res)}`);
    //   const res: any = await this.executionService.placeSingleLegIoc(
    //     config,
    //     target.leg,
    //     qty,
    //     remarks,
    //   );
    //   if (!res || (res.stat && res.stat !== 'Ok')) {
    //     this.logger.error(`${tag} order NOT accepted: ${JSON.stringify(res)}`);
    //   } else {
    //     this.logger.warn(`${tag} order accepted: ${JSON.stringify(res)}`);
    //   }
    // }

    // 4) qty: triggered leg = lots * 2, other leg = lots * 1
    const other = target === a ? b : a;
    const lots = config.neutralizeLotsPerTrade ?? 1;
    const targetLots = lots * this.TRIGGERED_LEG_MULTIPLIER;
    const otherLots = lots;
    const targetQty = target.lotSize * targetLots;
    const otherQty = other.lotSize * otherLots;

    if (targetQty <= 0 || otherQty <= 0) {
      this.logger.warn(
        `${tag} skip: qty<=0 (target=${targetQty}, other=${otherQty}, lotSizes=${target.lotSize}/${other.lotSize})`,
      );
      return;
    }

    // 5) max live investment guard - per leg, BOTH legs are being added to
    const maxInvest = config.neutralizeMaxInvestment ?? 150000;
    const targetProjected = target.liveValue + targetQty * target.livePrice;
    const otherProjected = other.liveValue + otherQty * other.livePrice;

    if (targetProjected > maxInvest || otherProjected > maxInvest) {
      this.logger.warn(
        `${tag} TRIGGERED but leg cap reached: ` +
          `${target.leg.tradingSymbol} projected=${targetProjected.toFixed(0)} | ` +
          `${other.leg.tradingSymbol} projected=${otherProjected.toFixed(0)} | max=${maxInvest} - skipping both`,
      );
      return;
    }

    // 6) place both legs together (IOC)
    // const remarksTarget = `NEUTRALIZED DELTA ${target.leg.optionType} r=${ratio.toFixed(3)} ${direction} ${triggerValue}`;
    // const remarksOther = `NEUTRALIZED DELTA PAIR ${other.leg.optionType}`;

    // remarks with underlying price
    const underlyingPrice = Number(config.ltp ?? 0);

    const remarksTarget = `NEUTRALIZED DELTA ${target.leg.optionType} r=${ratio.toFixed(3)} ${direction} ${triggerValue} | IDX=${underlyingPrice}`;

    const remarksOther = `NEUTRALIZED DELTA PAIR ${other.leg.optionType} | IDX=${underlyingPrice}`;

    // this.logger.warn(
    //   `${tag} placing ${target.leg.side} ${targetQty} ${target.leg.tradingSymbol} (triggered, ${targetLots} lots) + ` +
    //     `${other.leg.side} ${otherQty} ${other.leg.tradingSymbol} (pair, ${otherLots} lots) | ${remarksTarget}`,
    // );

    this.logger.warn(
      `${tag} placing ${target.leg.side} ${targetQty} ${target.leg.tradingSymbol} (triggered, ${targetLots} lots) + ` +
        `${other.leg.side} ${otherQty} ${other.leg.tradingSymbol} (pair, ${otherLots} lots) | ${remarksTarget} | ` +
        `Underlying Price: ${underlyingPrice}`,
    );

    this.lastOrderAt.set(id, Date.now());
    const results = await this.executionService.placeLegsIocTogether(config, [
      { leg: target.leg, qty: targetQty, remarks: remarksTarget },
      { leg: other.leg, qty: otherQty, remarks: remarksOther },
    ]);

    if (!results) {
      this.logger.error(`${tag} paired order NOT placed (see earlier log)`);
      return;
    }
    for (const r of results) {
      if (r.ok) {
        this.logger.warn(
          `${tag} accepted ${r.symbol} qty=${r.qty}: ${JSON.stringify(r.response)}`,
        );
      } else {
        this.logger.error(
          `${tag} NOT accepted ${r.symbol} qty=${r.qty}: ${JSON.stringify(r.response)}`,
        );
      }
    }
  }
  // =====================================================
  // Read running legs from the RMS trade json (data/AutoStradleTrade)
  // =====================================================
  private async getRunningLegsFromJson(
    config: AutoStradleDataEntity,
    tag: string,
  ): Promise<RunningLeg[] | null> {
    try {
      const res = await this.executionService.getActiveTradeData();
      if (!res?.success || !Array.isArray(res.data)) {
        this.logger.debug(`${tag} skip: no trade json found`);
        return null;
      }

      const id = config._id.toString();
      const entry = res.data.find((f: any) => String(f.data?._id) === id);
      const tradeJson = entry?.data;
      if (!tradeJson) {
        this.logger.debug(`${tag} skip: no trade json for this config`);
        return null;
      }

      // Get underlying index price from RMS trade JSON
      const underlyingPrice = Number(tradeJson.ltp ?? config.ltp ?? 0);

      // staleness guard
      const updatedStr = tradeJson.underlyingDayRange?.lastUpdatedIST;
      const updatedMs = updatedStr ? new Date(updatedStr).getTime() : NaN;
      if (
        !Number.isNaN(updatedMs) &&
        Date.now() - updatedMs > this.MAX_JSON_AGE_MS
      ) {
        this.logger.warn(
          `${tag} skip: trade json stale (${Math.round((Date.now() - updatedMs) / 1000)}s old)`,
        );
        return null;
      }

      const legs = tradeJson.legsData;
      if (!Array.isArray(legs) || legs.length < 2) {
        this.logger.debug(`${tag} skip: json has <2 legs`);
        return null;
      }

      const result: RunningLeg[] = [];
      for (const leg of legs) {
        const openQty = Math.abs(Number(leg.openNetQty ?? 0));
        const liveValue = Number(leg.liveValue);
        const livePrice = Number(leg.livePrice);

        if (!(openQty > 0)) {
          this.logger.debug(
            `${tag} skip: ${leg.tradingSymbol} not open (openNetQty=${leg.openNetQty})`,
          );
          return null;
        }
        if (!(liveValue > 0) || !(livePrice > 0)) {
          this.logger.debug(
            `${tag} skip: ${leg.tradingSymbol} liveValue/livePrice missing`,
          );
          return null;
        }

        result.push({
          leg,
          lotSize: await this.resolveLotSize(leg),
          livePrice,
          liveValue,
          valueRatio: Number(leg.valueRatio),
          underlyingPrice,
        });
      }
      return result;
    } catch (err: any) {
      this.logger.error(
        `${tag} getRunningLegsFromJson error`,
        err?.stack || err,
      );
      return null;
    }
  }

  // lot size: instruments map first, then net position "ls"
  private async resolveLotSize(leg: any): Promise<number> {
    const fromMap = this.executionService.getLotSizeFor(
      leg.tokenNumber,
      leg.exch,
    );
    if (fromMap > 1) return fromMap;

    try {
      const positions = await this.exchangeDataService.getNetPositions();
      const pos = Array.isArray(positions)
        ? positions.find(
            (p: any) =>
              String(p.token ?? '').trim() === String(leg.tokenNumber).trim() &&
              String(p.raw?.exch ?? '')
                .trim()
                .toUpperCase() === String(leg.exch).trim().toUpperCase(),
          )
        : undefined;
      return Number(pos?.raw?.ls) || fromMap;
    } catch {
      return fromMap;
    }
  }

  private isGloballyEnabled(): boolean {
    return (
      String(this.configService.get('AUTO_NEUTRALIZE_DELTA', 'false'))
        .trim()
        .toLowerCase() === 'true'
    );
  }

  /** Mon-Fri, 09:16-15:30 IST */
  private isMarketOpenIST(): boolean {
    const ist = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
    const day = ist.getUTCDay();
    if (day === 0 || day === 6) return false;
    const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
    return mins >= 9 * 60 + 16 && mins <= 15 * 60 + 30;
  }
}
