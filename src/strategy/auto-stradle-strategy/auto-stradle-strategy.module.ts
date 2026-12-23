import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ScheduleModule } from '@nestjs/schedule';
import { AutoStradleDataEntity } from 'src/database/entities/auto-stradle-data.entity';
import { AutoStradleStrategyController } from './auto-stradle-strategy.controller';
import { AutoStradleStrategyService } from './auto-stradle-strategy.service';
import { OrdersModule } from 'src/orders/orders.module';
import { MarketModule } from 'src/market/market.module';
import { AutoStradleRuntimeHelper } from './auto-stradle-runtime.helper';
import { AutoStradleExecutionService } from './auto-stradle-execution.service';
import { ExchangeDataModule } from '../exchange-data/exchange-data.module';
import { AutoStradleExecutionController } from './auto-stradle-execution.controller';
import { AutoStradleRMSService } from './auto-stradle-rms.service';
import { TelegramModule } from 'src/telegram/telegram.module';
import { AutoSquareOffService } from './auto-square-off.service';
import { AutoSquareOffAllPositionsService } from './Auto-square-off-all-positions.service';
import { VwapCacheService } from './vwap-cache.service';
import { AutoStradleUnderlyingDiffService } from './auto-stradle-underlying-diff.service';
import { AutoStradleNeutralizeDeltaService } from './auto-stradle-neutralize-delta.service';
import { AutoStradleParamUpdaterService } from './auto-stradle-param-updater.service';

@Module({
  imports: [
    TypeOrmModule.forFeature([AutoStradleDataEntity]),
    ScheduleModule.forRoot(),
    OrdersModule,
    MarketModule,
    ExchangeDataModule, // ⭐ ADD THIS
    TelegramModule, // ⭐ ADD THIS
  ],
  controllers: [AutoStradleStrategyController, AutoStradleExecutionController],
  providers: [
    AutoStradleStrategyService,
    AutoStradleRuntimeHelper,
    AutoStradleExecutionService,
    AutoStradleRMSService, // ⭐ ADD THIS
    AutoSquareOffService,
    AutoSquareOffAllPositionsService, // ⭐ ADD THIS
    // VwapCacheService, // ⭐ NEW
    AutoStradleUnderlyingDiffService, // ⭐ add
    AutoStradleNeutralizeDeltaService, // neutralization of delta for stradle positions
    AutoStradleParamUpdaterService,
  ],
  exports: [AutoStradleStrategyService, AutoStradleRuntimeHelper],
})
export class AutoStradleStrategyModule {}
