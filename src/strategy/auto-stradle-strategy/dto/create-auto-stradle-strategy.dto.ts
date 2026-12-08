import { Transform, Type } from 'class-transformer';
import {
  IsEnum,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Min,
  ValidateNested,
  IsBoolean,
  IsIn,
} from 'class-validator';
import { AutoStradleLegDto } from './auto-stradle-leg.dto';

enum TradeSide {
  BUY = 'BUY',
  SELL = 'SELL',
  EXIT = 'EXIT',
}

export class CreateAutoStradleStrategyDto {
  @IsString()
  @IsNotEmpty()
  strategyName: string; // e.g., "StradleTrades" - MANDATORY

  @IsString()
  @IsNotEmpty()
  tokenNumber: string; // e.g., "48236" - MANDATORY

  @IsString()
  @IsNotEmpty()
  exchange: string; // e.g., "NFO" - MANDATORY

  @IsString()
  @IsNotEmpty()
  symbolName: string; // e.g., "NIFTY17FEB26C26000" - MANDATORY

  @IsNumber()
  @IsNotEmpty()
  @Min(1, { message: 'quantityLots must be at least 1' })
  quantityLots: number; // Default: 1 - MANDATORY

  @IsEnum(TradeSide, { message: 'side must be one of BUY, SELL, EXIT' })
  @IsNotEmpty()
  side: TradeSide; // MANDATORY

  @IsEnum(['INTRADAY', 'NORMAL', 'DELIVERY'])
  @IsNotEmpty()
  productType: 'INTRADAY' | 'NORMAL' | 'DELIVERY'; // MANDATORY

  @IsNumber()
  @Min(1, { message: 'legs count must be at least 1' })
  @IsNotEmpty()
  legs: number; // e.g., 2 - MANDATORY

  @IsNotEmpty()
  @ValidateNested({ each: true })
  @Type(() => AutoStradleLegDto)
  legsData: AutoStradleLegDto[]; // MANDATORY - array of legs matching legs count

  @IsNumber()
  @Min(0, { message: 'amountForLotCalEachLeg cannot be negative' })
  @IsNotEmpty()
  amountForLotCalEachLeg: number; // e.g., 25000 - MANDATORY

  @IsNumber()
  @Min(0, { message: 'profitBookingPercentage cannot be negative' })
  @IsNotEmpty()
  profitBookingPercentage: number; // e.g., 10 (represents 10%) - MANDATORY

  @IsNumber()
  @Min(0, { message: 'stoplossBookingPercentage cannot be negative' })
  @IsNotEmpty()
  stoplossBookingPercentage: number; // e.g., 10 (represents 10%) - MANDATORY

  @IsNumber()
  @Min(0, { message: 'otmDifference cannot be negative' })
  @IsNotEmpty()
  otmDifference: number; // e.g., 0.25 (represents 0.25%) - MANDATORY

  @IsOptional()
  @IsEnum(['ACTIVE', 'INACTIVE'])
  status?: 'ACTIVE' | 'INACTIVE'; // Optional status

  @IsOptional()
  @IsNumber()
  ltp?: number; // last traded price - Optional, can be updated from market data feed

  // adding new data
  @IsOptional()
  @IsNumber()
  @Min(0, { message: 'ceAmountMultiplier cannot be negative' })
  ceAmountMultiplier?: number; // default 1 if not provided

  @IsOptional()
  @IsNumber()
  @Min(0, { message: 'peAmountMultiplier cannot be negative' })
  peAmountMultiplier?: number; // default 1 if not provided

  @IsOptional()
  @IsNumber()
  @Min(0, { message: 'exitRatio cannot be negative' })
  exitRatio?: number; // default 1.75 if not provided

  @IsOptional()
  @IsNumber()
  @Min(0, { message: 'exitRatioCe cannot be negative' })
  exitRatioCe?: number;

  @IsOptional()
  @IsNumber()
  @Min(0, { message: 'exitRatioPe cannot be negative' })
  exitRatioPe?: number;

  @IsOptional()
  @IsNumber()
  @Min(0, { message: 'vwapTriggerPercentage cannot be negative' })
  vwapTriggerPercentage?: number; // e.g. 0.50 represents 0.50%

  @IsOptional()
  @Transform(({ value }) => value ?? 0)
  @IsNumber({}, { message: 'underlyingDifference must be a number' })
  underlyingDifference?: number = 0;

  @IsOptional()
  @IsBoolean()
  dayHighLowExitEnabled?: boolean; // default false

  @IsOptional()
  @IsNumber()
  @Min(0, { message: 'dayHighLowThresholdPercent cannot be negative' })
  dayHighLowThresholdPercent?: number; // 0.02 means 0.02%

  // delta neutralization support
  @IsOptional() @IsBoolean() neutralizeDeltaEnabled?: boolean;
  @IsOptional() @IsNumber() @Min(1) neutralizeLotsPerTrade?: number;
  @IsOptional() @IsNumber() @Min(0) neutralizeTriggerRatio?: number;
  @IsOptional() @IsNumber() @Min(0) neutralizeTriggerRatioCe?: number;
  @IsOptional() @IsNumber() @Min(0) neutralizeTriggerRatioPe?: number;
  @IsOptional() @IsIn(['BELOW', 'ABOVE']) neutralizeTriggerDirection?:
    | 'BELOW'
    | 'ABOVE';
  @IsOptional() @IsNumber() @Min(1) neutralizeCheckIntervalSec?: number;
  @IsOptional() @IsNumber() @Min(0) neutralizeMaxInvestment?: number;

  // CE/PE LTP ratio exit
  @IsOptional() @IsBoolean() exitOnCePeLtpRatio?: boolean;
  @IsOptional() @IsNumber() @Min(0) cePeRatioUpper?: number;
  @IsOptional() @IsNumber() @Min(0) cePeRatioLower?: number;
}
