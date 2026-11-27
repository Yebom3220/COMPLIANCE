/**
 * Copyright (c) 2026 stellar-compliance-kit
 * SPDX-License-Identifier: MIT
 */

/**
 * horizon-listener's phase-specific binding of the generic
 * `@compliance-adapters/metrics` registry (shared with sanctions-oracle).
 *
 * Phases tracked
 * ──────────────
 * rpc_poll    — each call to `eventSource.getEvents()`
 * event_relay — each call to the `onEvent` handler (one per received event)
 * webhook     — each call to a `WebhookSender.send()` (tracked at call site)
 *
 * Gauges
 * ──────
 * ledger_lag  — latest ledger reported by RPC minus the last processed ledger
 */

import {
  MetricsRegistry as GenericMetricsRegistry,
  NoopMetricsRegistry as GenericNoopMetricsRegistry,
  type Counter,
  type Gauge,
  type Histogram,
  type Outcome,
  type PhaseMetricsRegistryOptions,
} from '@compliance-adapters/metrics';

export { DEFAULT_HISTOGRAM_BUCKETS, metricsHandler, OtlpMetricsExporter } from '@compliance-adapters/metrics';
export type { Counter, Histogram, Outcome };
export { DEFAULT_HISTOGRAM_BUCKETS };
export type { Counter, Gauge, Histogram, Outcome };

export type Phase = 'rpc_poll' | 'event_relay' | 'webhook' | 'rpc_failover';

const PHASES: Phase[] = ['rpc_poll', 'event_relay', 'webhook', 'rpc_failover'];

/** `prefix` defaults to `horizon_listener`. */
export type MetricsRegistryOptions = PhaseMetricsRegistryOptions<Phase>;

/**
 * Holds a counter and a histogram for horizon-listener phases.
 *
 * Pass an instance to `HorizonListenerOptions.metrics` (or
 * `HttpWebhookSenderOptions.metrics`) to enable recording.  Omit it entirely
 * to use the built-in no-op registry — there is zero overhead.
 *
 * @example
 * ```ts
 * import { MetricsRegistry } from 'horizon-listener';
 *
 * const metrics = new MetricsRegistry({ prefix: 'my_listener' });
 * metrics.setLedgerLag(3);
 * console.log(metrics.expose()); // Prometheus text exposition
 * ```
 */
export class MetricsRegistry extends GenericMetricsRegistry<Phase> {
  private readonly gaugePrefix: string;
  private ledgerLag = 0;
  private dlqSize = 0;

  constructor(options: MetricsRegistryOptions = {}) {
    const prefix = options.prefix ?? 'horizon_listener';
    super({ ...options, prefix, phases: PHASES });
    this.gaugePrefix = prefix;
  }

  /**
   * Sets the `<prefix>_ledger_lag` gauge (latest ledger − processed ledger).
   *
   * @example
   * ```ts
   * const metrics = new MetricsRegistry();
   * metrics.setLedgerLag(5);
   * metrics.getLedgerLag(); // 5
   * ```
   */
  setLedgerLag(lag: number): void {
    this.ledgerLag = lag;
  }

  /**
   * Returns the most recently recorded ledger lag.
   *
   * @example
   * ```ts
   * const metrics = new MetricsRegistry();
   * metrics.setLedgerLag(2);
   * metrics.getLedgerLag(); // 2
   * ```
   */
  getLedgerLag(): number {
    return this.ledgerLag;
  }

  /** Sets the `<prefix>_dlq_size` gauge (current dead-letter queue depth). */
  setDlqSize(size: number): void {
    this.dlqSize = size;
  }

  getDlqSize(): number {
    return this.dlqSize;
  }

  /**
   * Renders all metrics in Prometheus text exposition format, including the
   * `ledger_lag` gauge.
   *
   * @example
   * ```ts
   * const metrics = new MetricsRegistry({ prefix: 'demo' });
   * metrics.setLedgerLag(1);
   * const text = metrics.expose();
   * // contains: demo_ledger_lag 1
   * ```
   */
  override expose(): string {
    const lagName = `${this.gaugePrefix}_ledger_lag`;
    const dlqName = `${this.gaugePrefix}_dlq_size`;
    return (
      super.expose() +
      `# HELP ${lagName} Latest ledger minus last processed ledger\n` +
      `# TYPE ${lagName} gauge\n${lagName} ${this.ledgerLag}\n` +
      `# HELP ${dlqName} Current number of dead-lettered events\n` +
      `# TYPE ${dlqName} gauge\n${dlqName} ${this.dlqSize}\n`
    );
  }
}

/**
 * A no-op registry that discards all observations.
 * Used as the default so callers that don't provide a registry pay no cost.
 *
 * @example
 * ```ts
 * import { NoopMetricsRegistry } from 'horizon-listener';
 *
 * const metrics = new NoopMetricsRegistry();
 * metrics.setLedgerLag(10);   // discarded
 * metrics.getLedgerLag();     // 0
 * ```
 */
export class NoopMetricsRegistry extends GenericNoopMetricsRegistry<Phase> {
  /**
   * Discards the provided ledger lag.
   *
   * @example
   * ```ts
   * new NoopMetricsRegistry().setLedgerLag(42); // no-op
   * ```
   */
  setLedgerLag(_lag: number): void {}

  /**
   * Always returns `0`.
   *
   * @example
   * ```ts
   * new NoopMetricsRegistry().getLedgerLag(); // 0
   * ```
   */
  getLedgerLag(): number {
    return 0;
  }

  setDlqSize(_size: number): void {}

  getDlqSize(): number {
    return 0;
  }
}

export type AnyMetricsRegistry = MetricsRegistry | NoopMetricsRegistry;
