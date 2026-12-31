import { FindTripsQuery } from '@/infrastructure/persistence/queries/FindTripsQuery';
import { CachedFindTripsQuery } from '@/infrastructure/persistence/queries/CachedFindTripsQuery';
import { D1KnownStopIds } from '@/infrastructure/persistence/queries/KnownStopIds';
import {
  createTimetableLookupGuard,
  resolveClientKey,
} from '@/infrastructure/ratelimit/TimetableLookupLimiter';
import type {
  ClientKey,
  TimetableLookupGuard,
} from '@/infrastructure/ratelimit/TimetableLookupLimiter';
import { DrizzleStopRepository } from '@/infrastructure/persistence/repositories/DrizzleStopRepository';
import { CachedStopNameRepository } from '@/infrastructure/persistence/repositories/CachedStopNameRepository';
import { DrizzleRouteRepository } from '@/infrastructure/persistence/repositories/DrizzleRouteRepository';
import { DrizzleTripRepository } from '@/infrastructure/persistence/repositories/DrizzleTripRepository';
import { DrizzleStopTimeRepository } from '@/infrastructure/persistence/repositories/DrizzleStopTimeRepository';
import { CachedStopTimeRepository } from '@/infrastructure/persistence/repositories/CachedStopTimeRepository';
import { DrizzleCalendarRepository } from '@/infrastructure/persistence/repositories/DrizzleCalendarRepository';
import { SnapshotRealtimeRepository } from '@/infrastructure/external/realtime/SnapshotRealtimeRepository';
import { TripFinderService } from '@/domain/services/TripFinderService';
import { TimeCalculationService } from '@/domain/services/TimeCalculationService';
import { FindNextBusesUseCase } from '@/application/use-cases/FindNextBusesUseCase';
import { GetTripsUseCase } from '@/application/use-cases/GetTripsUseCase';
import { BatchTripsUseCase } from '@/application/use-cases/BatchTripsUseCase';
import { ForceUpdateRealtimeUseCase } from '@/application/use-cases/ForceUpdateRealtimeUseCase';
import { GetCacheInfoUseCase } from '@/application/use-cases/GetCacheInfoUseCase';
import { GetRealtimeFreshnessUseCase } from '@/application/use-cases/GetRealtimeFreshnessUseCase';
import { GetRealtimeTripDetailUseCase } from '@/application/use-cases/GetRealtimeTripDetailUseCase';
import type { IStopRepository } from '@/domain/repositories';
import type { IRouteRepository } from '@/domain/repositories';
import type { ITripRepository } from '@/domain/repositories';
import type { IStopTimeRepository } from '@/domain/repositories';
import type { ICalendarRepository } from '@/domain/repositories';
import type { IRealtimeRepository } from '@/domain/repositories';
import type { IFindTripsQuery } from '@/domain/queries';
import type { Env } from '@/types';

/**
 * サービスファクトリー
 *
 * Cloudflare Workers環境に適したDIコンテナ。
 * 各リクエストごとに新しいインスタンスを生成します。
 */
export class ServiceFactory {
  // リポジトリのキャッシュ（1リクエスト内で再利用）
  private stopRepo?: IStopRepository;
  private routeRepo?: IRouteRepository;
  private tripRepo?: ITripRepository;
  private stopTimeRepo?: IStopTimeRepository;
  private calendarRepo?: ICalendarRepository;
  private realtimeRepo?: IRealtimeRepository;

  // クエリのキャッシュ
  private findTripsQuery?: IFindTripsQuery;

  // サービスのキャッシュ
  private tripFinderService?: TripFinderService;
  private timeCalculationService?: TimeCalculationService;

  /**
   * @param env Cloudflare Workers の環境変数・バインディング
   * @param ctx 実行コンテキスト。時刻表キャッシュの書き込みを waitUntil に逃がすために使う
   * @param client 利用者を区別するキー。時刻表のキャッシュ外検索の回数制限に使う
   *   （省略時は接続元が分からないものとして扱う）
   */
  constructor(
    private readonly env: Env,
    private readonly ctx?: ExecutionContext,
    private readonly client: ClientKey = resolveClientKey(new Headers())
  ) {}

  private lookupGuard?: TimetableLookupGuard;

  /** キャッシュ外の検索の回数確認（時刻表と経由地の停車順序で共有する） */
  private getLookupGuard(): TimetableLookupGuard {
    if (!this.lookupGuard) {
      this.lookupGuard = createTimetableLookupGuard(
        {
          mode: this.env.RATE_LIMIT_MODE,
          isolateMode: this.env.RATE_LIMIT_ISOLATE_MODE,
          counter: this.env.RATE_LIMIT_COUNTER,
          binding: this.env.TIMETABLE_RATE_LIMITER,
        },
        this.client
      );
    }
    return this.lookupGuard;
  }

  // ========================================
  // リポジトリの取得
  // ========================================

  getStopRepository(): IStopRepository {
    if (!this.stopRepo) {
      // 停留所名は改正まで不変なのでisolateメモリでキャッシュし、
      // ウォーム経路のリクエスト毎D1クエリをなくす
      this.stopRepo = new CachedStopNameRepository(
        new DrizzleStopRepository(this.env.DB)
      );
    }
    return this.stopRepo;
  }

  getRouteRepository(): IRouteRepository {
    if (!this.routeRepo) {
      this.routeRepo = new DrizzleRouteRepository(this.env.DB);
    }
    return this.routeRepo;
  }

  getTripRepository(): ITripRepository {
    if (!this.tripRepo) {
      this.tripRepo = new DrizzleTripRepository(this.env.DB);
    }
    return this.tripRepo;
  }

  getStopTimeRepository(): IStopTimeRepository {
    if (!this.stopTimeRepo) {
      // 経由地フィルタの停車順序はisolateメモリでキャッシュし、同じ組をD1へ問い合わせ直さない
      this.stopTimeRepo = new CachedStopTimeRepository(
        new DrizzleStopTimeRepository(this.env.DB),
        this.getLookupGuard()
      );
    }
    return this.stopTimeRepo;
  }

  getCalendarRepository(): ICalendarRepository {
    if (!this.calendarRepo) {
      this.calendarRepo = new DrizzleCalendarRepository(this.env.DB);
    }
    return this.calendarRepo;
  }

  getRealtimeRepository(): IRealtimeRepository {
    if (!this.realtimeRepo) {
      // 読み取りはR2スナップショット経由（DOはポーラー専用で、読み取り経路からは外す）
      this.realtimeRepo = new SnapshotRealtimeRepository(this.env, this.ctx);
    }
    return this.realtimeRepo;
  }

  // ========================================
  // クエリの取得
  // ========================================

  /**
   * トリップ検索クエリを取得
   *
   * 曜日ごとの時刻表はGTFS静的データが更新されるまで変わらないため、
   * KV（GTFS_CACHE）でラップしてD1への読み取りを削減する。
   */
  getFindTripsQuery(): IFindTripsQuery {
    if (!this.findTripsQuery) {
      this.findTripsQuery = new CachedFindTripsQuery(
        new FindTripsQuery(this.env.DB),
        this.env.GTFS_CACHE,
        this.ctx,
        this.env.CACHE_WRITE_DISABLED === 'true',
        new D1KnownStopIds(this.env.DB, this.ctx),
        this.getLookupGuard()
      );
    }
    return this.findTripsQuery;
  }

  // ========================================
  // ドメインサービスの取得
  // ========================================

  getTripFinderService(): TripFinderService {
    if (!this.tripFinderService) {
      this.tripFinderService = new TripFinderService(
        this.getFindTripsQuery(),
        this.getRealtimeRepository()
      );
    }
    return this.tripFinderService;
  }

  getTimeCalculationService(): TimeCalculationService {
    if (!this.timeCalculationService) {
      this.timeCalculationService = new TimeCalculationService();
    }
    return this.timeCalculationService;
  }

  // ========================================
  // ユースケースの取得
  // ========================================

  getFindNextBusesUseCase(): FindNextBusesUseCase {
    return new FindNextBusesUseCase(
      this.getTripFinderService(),
      this.getTimeCalculationService(),
      this.getStopRepository(),
      this.getStopTimeRepository(),
      this.getRealtimeRepository()
    );
  }

  getGetTripsUseCase(): GetTripsUseCase {
    return new GetTripsUseCase(this.getFindNextBusesUseCase());
  }

  getBatchTripsUseCase(): BatchTripsUseCase {
    return new BatchTripsUseCase(this.getFindNextBusesUseCase());
  }

  getForceUpdateRealtimeUseCase(): ForceUpdateRealtimeUseCase {
    return new ForceUpdateRealtimeUseCase(this.getRealtimeRepository());
  }

  getGetCacheInfoUseCase(): GetCacheInfoUseCase {
    return new GetCacheInfoUseCase(this.getRealtimeRepository());
  }

  getGetRealtimeFreshnessUseCase(): GetRealtimeFreshnessUseCase {
    return new GetRealtimeFreshnessUseCase(this.getRealtimeRepository());
  }

  getGetRealtimeTripDetailUseCase(): GetRealtimeTripDetailUseCase {
    return new GetRealtimeTripDetailUseCase(this.getRealtimeRepository());
  }
}
