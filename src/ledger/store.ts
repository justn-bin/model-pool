import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import initSqlJs from "sql.js";
import { defaultLedgerPath } from "../config/defaults.js";
import type { AllowedProviderId } from "../config/index.js";
import type { NormalizedProviderErrorCode, UsageInfo } from "../core/index.js";
import type { PrivacyClass } from "../core/policy.js";

export type LedgerProviderState =
  | "available"
  | "rate_limited"
  | "quota_exceeded"
  | "cooldown"
  | "outage"
  | "missing_credentials"
  | "privacy_blocked";

export type RetryAfterSource = "header" | "metadata" | "policy" | "none" | string;

export interface LedgerOptions {
  readonly path?: string;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
}

export interface RequestLogInput {
  readonly provider: AllowedProviderId;
  readonly model: string;
  readonly profile: string;
  readonly task?: string;
  readonly sensitivity: PrivacyClass;
  readonly success: boolean;
  readonly errorCode?: NormalizedProviderErrorCode;
  readonly latencyMs: number;
  readonly usage?: UsageInfo;
  readonly cooldownUntil?: Date | string;
  readonly retryAfterSource?: RetryAfterSource;
  readonly fallbackTarget?: AllowedProviderId;
  readonly userVisibleReason?: string;
  readonly createdAt?: Date;
}

export interface ProviderStateInput {
  readonly provider: AllowedProviderId;
  readonly state: LedgerProviderState;
  readonly model?: string;
  readonly profile?: string;
  readonly task?: string;
  readonly sensitivity?: PrivacyClass;
  readonly errorCode?: NormalizedProviderErrorCode;
  readonly cooldownUntil?: Date | string;
  readonly retryAfterSource?: RetryAfterSource;
  readonly fallbackTarget?: AllowedProviderId;
  readonly userVisibleReason?: string;
  readonly updatedAt?: Date;
}

export type RequestLogRow = {
  readonly id: number;
  readonly provider: AllowedProviderId;
  readonly model: string;
  readonly profile: string;
  readonly task: string | null;
  readonly sensitivity: PrivacyClass;
  readonly success: 0 | 1;
  readonly error_code: NormalizedProviderErrorCode | null;
  readonly latency_ms: number;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly total_tokens: number;
  readonly usage_estimated: 0 | 1;
  readonly cooldown_until: string | null;
  readonly retry_after_source: string | null;
  readonly fallback_target: AllowedProviderId | null;
  readonly user_visible_reason: string | null;
  readonly created_at: string;
};

export type ProviderStateRow = {
  readonly provider: AllowedProviderId;
  readonly state: LedgerProviderState;
  readonly model: string | null;
  readonly profile: string | null;
  readonly task: string | null;
  readonly sensitivity: PrivacyClass | null;
  readonly error_code: NormalizedProviderErrorCode | null;
  readonly cooldown_until: string | null;
  readonly retry_after_source: string | null;
  readonly fallback_target: AllowedProviderId | null;
  readonly user_visible_reason: string | null;
  readonly updated_at: string;
};

export type RouteHealthRow = {
  readonly provider: AllowedProviderId;
  readonly model: string;
  readonly success_count: number;
  readonly failure_count: number;
  readonly p50_latency_ms: number | null;
  readonly last_success_at: string | null;
  readonly last_failure_at: string | null;
  readonly cooldown_until: string | null;
  readonly error_code: NormalizedProviderErrorCode | null;
  readonly updated_at: string;
};

export type UsageSummary = {
  readonly windowHours: number;
  readonly since: string;
  readonly requestsTotal: number;
  readonly failuresTotal: number;
  readonly cooldownsTotal: number;
  readonly allTime: {
    readonly requestsTotal: number;
    readonly failuresTotal: number;
    readonly cooldownsTotal: number;
  };
  readonly byProvider: Readonly<Record<string, { readonly requests: number; readonly failures: number; readonly cooldowns: number }>>;
  readonly byModel: Readonly<Record<string, { readonly requests: number; readonly failures: number; readonly cooldowns: number }>>;
  readonly latency: Readonly<Record<string, { readonly p50LatencyMs: number | null; readonly lastSuccessAt: string | null }>>;
};

type SqlValue = number | string | Uint8Array | null;
type SqlRow = Record<string, SqlValue>;

type SqlDatabase = initSqlJs.Database;

const require = createRequire(import.meta.url);
const sqliteWasmPath = require.resolve("sql.js/dist/sql-wasm.wasm");
let sqlModulePromise: Promise<initSqlJs.SqlJsStatic> | undefined;

export class SQLiteLedgerStore {
  public readonly path: string;
  private readonly database: SqlDatabase;
  private closed = false;

  private constructor(ledgerPath: string, database: SqlDatabase) {
    this.path = ledgerPath;
    this.database = database;
    this.migrate();
  }

  public static async open(options: LedgerOptions = {}) {
    const ledgerPath = resolveLedgerPath(options);
    const SQL = await getSqlModule();
    const data = await readExistingDatabase(ledgerPath);
    const database = data ? new SQL.Database(data) : new SQL.Database();

    return new SQLiteLedgerStore(ledgerPath, database);
  }

  public logRequest(input: RequestLogInput) {
    this.assertOpen();
    const usage = input.usage ?? emptyUsage;

    this.database.run(
      `INSERT INTO request_log (
        provider, model, profile, task, sensitivity, success, error_code, latency_ms,
        input_tokens, output_tokens, total_tokens, usage_estimated, cooldown_until,
        retry_after_source, fallback_target, user_visible_reason, created_at
      ) VALUES (
        :provider, :model, :profile, :task, :sensitivity, :success, :errorCode, :latencyMs,
        :inputTokens, :outputTokens, :totalTokens, :usageEstimated, :cooldownUntil,
        :retryAfterSource, :fallbackTarget, :userVisibleReason, :createdAt
      )`,
      {
        ":provider": input.provider,
        ":model": input.model,
        ":profile": input.profile,
        ":task": input.task ?? null,
        ":sensitivity": input.sensitivity,
        ":success": input.success ? 1 : 0,
        ":errorCode": input.errorCode ?? null,
        ":latencyMs": input.latencyMs,
        ":inputTokens": usage.inputTokens,
        ":outputTokens": usage.outputTokens,
        ":totalTokens": usage.totalTokens,
        ":usageEstimated": usage.usageEstimated ? 1 : 0,
        ":cooldownUntil": normalizeDate(input.cooldownUntil),
        ":retryAfterSource": input.retryAfterSource ?? null,
        ":fallbackTarget": input.fallbackTarget ?? null,
        ":userVisibleReason": input.userVisibleReason ?? null,
        ":createdAt": (input.createdAt ?? new Date()).toISOString(),
      },
    );

    this.refreshRouteHealth(input.provider, input.model, input.createdAt ?? new Date());
    return this.lastInsertRowId();
  }

  public recordProviderState(input: ProviderStateInput) {
    this.assertOpen();

    this.database.run(
      `INSERT INTO provider_state (
        provider, state, model, profile, task, sensitivity, error_code, cooldown_until,
        retry_after_source, fallback_target, user_visible_reason, updated_at
      ) VALUES (
        :provider, :state, :model, :profile, :task, :sensitivity, :errorCode, :cooldownUntil,
        :retryAfterSource, :fallbackTarget, :userVisibleReason, :updatedAt
      )
      ON CONFLICT(provider) DO UPDATE SET
        state = excluded.state,
        model = excluded.model,
        profile = excluded.profile,
        task = excluded.task,
        sensitivity = excluded.sensitivity,
        error_code = excluded.error_code,
        cooldown_until = excluded.cooldown_until,
        retry_after_source = excluded.retry_after_source,
        fallback_target = excluded.fallback_target,
        user_visible_reason = excluded.user_visible_reason,
        updated_at = excluded.updated_at`,
      {
        ":provider": input.provider,
        ":state": input.state,
        ":model": input.model ?? null,
        ":profile": input.profile ?? null,
        ":task": input.task ?? null,
        ":sensitivity": input.sensitivity ?? null,
        ":errorCode": input.errorCode ?? null,
        ":cooldownUntil": normalizeDate(input.cooldownUntil),
        ":retryAfterSource": input.retryAfterSource ?? null,
        ":fallbackTarget": input.fallbackTarget ?? null,
        ":userVisibleReason": input.userVisibleReason ?? null,
        ":updatedAt": (input.updatedAt ?? new Date()).toISOString(),
      },
    );

    if (input.model) {
      this.refreshRouteHealth(input.provider, input.model, input.updatedAt ?? new Date());
    }
  }

  public getRequestLogs() {
    return this.selectAll<RequestLogRow>("SELECT * FROM request_log ORDER BY id ASC");
  }

  public getProviderStates() {
    return this.selectAll<ProviderStateRow>("SELECT * FROM provider_state ORDER BY provider ASC");
  }

  public getRouteHealth() {
    return this.selectAll<RouteHealthRow>("SELECT * FROM route_health ORDER BY provider ASC, model ASC");
  }

  public getUsageSummary(options: { readonly now?: Date; readonly windowHours?: number } = {}): UsageSummary {
    const now = options.now ?? new Date();
    const windowHours = options.windowHours ?? 24;
    const since = new Date(now.getTime() - windowHours * 60 * 60 * 1000).toISOString();
    const windowRows = this.selectAll<RequestLogRow>("SELECT * FROM request_log WHERE created_at >= :since ORDER BY id ASC", { ":since": since });
    const allRows = this.getRequestLogs();
    const healthRows = this.getRouteHealth();

    return {
      windowHours,
      since,
      requestsTotal: windowRows.length,
      failuresTotal: windowRows.filter((row) => row.success === 0).length,
      cooldownsTotal: windowRows.filter((row) => Boolean(row.cooldown_until)).length,
      allTime: {
        requestsTotal: allRows.length,
        failuresTotal: allRows.filter((row) => row.success === 0).length,
        cooldownsTotal: allRows.filter((row) => Boolean(row.cooldown_until)).length,
      },
      byProvider: aggregateUsage(windowRows, (row) => row.provider),
      byModel: aggregateUsage(windowRows, (row) => `${row.provider}/${row.model}`),
      latency: Object.fromEntries(healthRows.map((row) => [
        `${row.provider}/${row.model}`,
        { p50LatencyMs: row.p50_latency_ms, lastSuccessAt: row.last_success_at },
      ])),
    };
  }

  public async flush() {
    this.assertOpen();
    await mkdir(path.dirname(this.path), { recursive: true });
    await writeFile(this.path, this.database.export());
  }

  public async close() {
    if (this.closed) {
      return;
    }

    await this.flush();
    this.database.close();
    this.closed = true;
  }

  private migrate() {
    this.database.run(`
      CREATE TABLE IF NOT EXISTS request_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        provider TEXT NOT NULL CHECK (provider IN ('opencode', 'groq', 'ollama')),
        model TEXT NOT NULL,
        profile TEXT NOT NULL,
        task TEXT,
        sensitivity TEXT NOT NULL CHECK (sensitivity IN ('public', 'private', 'sensitive', 'secret')),
        success INTEGER NOT NULL CHECK (success IN (0, 1)),
        error_code TEXT,
        latency_ms INTEGER NOT NULL CHECK (latency_ms >= 0),
        input_tokens INTEGER NOT NULL DEFAULT 0 CHECK (input_tokens >= 0),
        output_tokens INTEGER NOT NULL DEFAULT 0 CHECK (output_tokens >= 0),
        total_tokens INTEGER NOT NULL DEFAULT 0 CHECK (total_tokens >= 0),
        usage_estimated INTEGER NOT NULL CHECK (usage_estimated IN (0, 1)),
        cooldown_until TEXT,
        retry_after_source TEXT,
        fallback_target TEXT CHECK (fallback_target IS NULL OR fallback_target IN ('opencode', 'groq', 'ollama')),
        user_visible_reason TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_request_log_provider_created_at
        ON request_log(provider, created_at);

      CREATE TABLE IF NOT EXISTS provider_state (
        provider TEXT PRIMARY KEY CHECK (provider IN ('opencode', 'groq', 'ollama')),
        state TEXT NOT NULL CHECK (state IN (
          'available', 'rate_limited', 'quota_exceeded', 'cooldown', 'outage', 'missing_credentials', 'privacy_blocked'
        )),
        model TEXT,
        profile TEXT,
        task TEXT,
        sensitivity TEXT CHECK (sensitivity IS NULL OR sensitivity IN ('public', 'private', 'sensitive', 'secret')),
        error_code TEXT,
        cooldown_until TEXT,
        retry_after_source TEXT,
        fallback_target TEXT CHECK (fallback_target IS NULL OR fallback_target IN ('opencode', 'groq', 'ollama')),
        user_visible_reason TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS route_health (
        provider TEXT NOT NULL CHECK (provider IN ('opencode', 'groq', 'ollama')),
        model TEXT NOT NULL,
        success_count INTEGER NOT NULL DEFAULT 0 CHECK (success_count >= 0),
        failure_count INTEGER NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
        p50_latency_ms INTEGER CHECK (p50_latency_ms IS NULL OR p50_latency_ms >= 0),
        last_success_at TEXT,
        last_failure_at TEXT,
        cooldown_until TEXT,
        error_code TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(provider, model)
      );
    `);
  }

  private refreshRouteHealth(provider: AllowedProviderId, model: string, updatedAt: Date) {
    const rows = this.selectAll<RequestLogRow>(
      "SELECT * FROM request_log WHERE provider = :provider AND model = :model ORDER BY id ASC",
      { ":provider": provider, ":model": model },
    );
    const successRows = rows.filter((row) => row.success === 1);
    const failureRows = rows.filter((row) => row.success === 0);
    const lastSuccess = successRows.at(-1);
    const lastFailure = failureRows.at(-1);
    const lastCooldown = rows.filter((row) => row.cooldown_until).at(-1);
    const latestError = [...failureRows].reverse().find((row) => row.error_code);
    const recentSuccessLatencies = successRows.slice(-20).map((row) => row.latency_ms).sort((left, right) => left - right);
    const p50LatencyMs = median(recentSuccessLatencies);

    this.database.run(
      `INSERT INTO route_health (
        provider, model, success_count, failure_count, p50_latency_ms, last_success_at,
        last_failure_at, cooldown_until, error_code, updated_at
      ) VALUES (
        :provider, :model, :successCount, :failureCount, :p50LatencyMs, :lastSuccessAt,
        :lastFailureAt, :cooldownUntil, :errorCode, :updatedAt
      )
      ON CONFLICT(provider, model) DO UPDATE SET
        success_count = excluded.success_count,
        failure_count = excluded.failure_count,
        p50_latency_ms = excluded.p50_latency_ms,
        last_success_at = excluded.last_success_at,
        last_failure_at = excluded.last_failure_at,
        cooldown_until = excluded.cooldown_until,
        error_code = excluded.error_code,
        updated_at = excluded.updated_at`,
      {
        ":provider": provider,
        ":model": model,
        ":successCount": successRows.length,
        ":failureCount": failureRows.length,
        ":p50LatencyMs": p50LatencyMs,
        ":lastSuccessAt": lastSuccess?.created_at ?? null,
        ":lastFailureAt": lastFailure?.created_at ?? null,
        ":cooldownUntil": lastCooldown?.cooldown_until ?? null,
        ":errorCode": latestError?.error_code ?? null,
        ":updatedAt": updatedAt.toISOString(),
      },
    );
  }

  private lastInsertRowId() {
    const row = this.selectOne<{ readonly id: number }>("SELECT last_insert_rowid() AS id");
    return row.id;
  }

  private selectAll<T extends SqlRow>(sql: string, params: Readonly<Record<string, SqlValue>> = {}) {
    const statement = this.database.prepare(sql);
    statement.bind(params);
    const rows: T[] = [];

    try {
      while (statement.step()) {
        rows.push(statement.getAsObject() as T);
      }
    } finally {
      statement.free();
    }

    return rows;
  }

  private selectOne<T extends SqlRow>(sql: string) {
    const rows = this.selectAll<T>(sql);
    const row = rows[0];

    if (!row) {
      throw new Error("Ledger query returned no rows");
    }

    return row;
  }

  private assertOpen() {
    if (this.closed) {
      throw new Error("Ledger store is closed");
    }
  }
}

export function resolveLedgerPath(options: LedgerOptions = {}) {
  const cwd = options.cwd ?? process.cwd();
  const configuredPath = options.path ?? options.env?.MODELPOOL_LEDGER ?? process.env.MODELPOOL_LEDGER ?? defaultLedgerPath;
  return path.resolve(cwd, configuredPath);
}

const emptyUsage: UsageInfo = {
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  usageEstimated: false,
};

function aggregateUsage(rows: readonly RequestLogRow[], keyForRow: (row: RequestLogRow) => string) {
  const aggregate: Record<string, { requests: number; failures: number; cooldowns: number }> = {};
  for (const row of rows) {
    const key = keyForRow(row);
    const current = aggregate[key] ?? { requests: 0, failures: 0, cooldowns: 0 };
    aggregate[key] = {
      requests: current.requests + 1,
      failures: current.failures + (row.success === 0 ? 1 : 0),
      cooldowns: current.cooldowns + (row.cooldown_until ? 1 : 0),
    };
  }

  return aggregate;
}

function median(values: readonly number[]) {
  if (values.length === 0) {
    return null;
  }

  return values[Math.floor((values.length - 1) / 2)] ?? null;
}

async function getSqlModule() {
  sqlModulePromise ??= initSqlJs({ locateFile: () => sqliteWasmPath });
  return sqlModulePromise;
}

async function readExistingDatabase(ledgerPath: string) {
  try {
    return await readFile(ledgerPath);
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return undefined;
    }

    throw error;
  }
}

function normalizeDate(value: Date | string | undefined) {
  if (value === undefined) {
    return null;
  }

  return value instanceof Date ? value.toISOString() : value;
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
