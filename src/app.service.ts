import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { ImapFlow } from 'imapflow';
import { createTransport, Transporter } from 'nodemailer';

type DelayStats = {
  sampleCount: number;
  averageMs: number | null;
  low1PercentAverageMs: number | null;
  minMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  maxMs: number | null;
};

type RatioStats = {
  sentSuccess: string;
  receivedOverSent: string;
};

type PendingDelivery = {
  traceId: string;
  subject: string;
  sentAt: string;
  sentAtMs: number;
};

type DeliverySample = {
  traceId: string;
  subject: string;
  sentAt: string;
  receivedAt: string;
  delayMs: number;
};

type MailCheckStatus = {
  totalSent: number;
  successCount: number;
  failCount: number;
  startedAt: string;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  trackingEnabled: boolean;
  pendingCount: number;
  receivedCount: number;
  lastReceivedAt: string | null;
  ratios: RatioStats;
  delayStats: DelayStats;
  smtpHost: string;
  smtpPort: number;
  target: string;
};

@Injectable()
export class AppService implements OnModuleInit, OnModuleDestroy {
  private readonly intervalMs = 30_000;
  private readonly startedAt = new Date().toISOString();
  private readonly isEnabled = process.env.MAIL_CHECK_ENABLED !== 'false';
  private readonly deliveryPrefix = '[MAIL-CHECK';
  private readonly maxSamples = Number(process.env.MAX_DELIVERY_SAMPLES ?? 1000);
  private transporter!: Transporter;
  private timer: NodeJS.Timeout | null = null;
  private deliveryTimer: NodeJS.Timeout | null = null;
  private isSending = false;
  private isPollingInbox = false;
  private sendIndex = 0;
  private successCount = 0;
  private failCount = 0;
  private lastAttemptAt: string | null = null;
  private lastSuccessAt: string | null = null;
  private lastError: string | null = null;
  private lastReceivedAt: string | null = null;
  private lastScannedUid = 0;
  private readonly pendingDeliveries = new Map<string, PendingDelivery>();
  private readonly deliverySamples: DeliverySample[] = [];

  private readonly smtpHost = process.env.SMTP_HOST ?? '';
  private readonly smtpPort = Number(process.env.SMTP_PORT ?? 465);
  private readonly smtpUser = process.env.SMTP_USER ?? '';
  private readonly smtpPass = process.env.SMTP_PASS ?? '';
  private readonly smtpFrom = process.env.SMTP_FROM ?? this.smtpUser;
  private readonly target = process.env.TARGET ?? '';
  private readonly imapHost = process.env.IMAP_HOST ?? '';
  private readonly imapPort = Number(process.env.IMAP_PORT ?? 993);
  private readonly imapUser = process.env.IMAP_USER ?? '';
  private readonly imapPass = process.env.IMAP_PASS ?? '';
  private readonly imapMailbox = process.env.IMAP_MAILBOX ?? 'INBOX';
  private readonly imapSecure = process.env.IMAP_SECURE !== 'false';
  private readonly imapPollMs = Number(process.env.IMAP_POLL_MS ?? 15_000);
  private readonly imapDebug = process.env.IMAP_DEBUG === 'true';

  onModuleInit(): void {
    if (!this.isEnabled || process.env.NODE_ENV === 'test') {
      console.log('Mail checker is disabled for this environment.');
      return;
    }

    this.validateConfig();

    this.transporter = createTransport({
      host: this.smtpHost,
      port: this.smtpPort,
      secure: this.smtpPort === 465,
      auth: {
        user: this.smtpUser,
        pass: this.smtpPass,
      },
    });

    void this.sendCheckMail();
    this.timer = setInterval(() => {
      void this.sendCheckMail();
    }, this.intervalMs);

    if (this.isDeliveryTrackingEnabled()) {
      void this.pollInboxForDelivery();
      this.deliveryTimer = setInterval(() => {
        void this.pollInboxForDelivery();
      }, this.imapPollMs);
      console.log(
        `Delivery tracking enabled. Polling ${this.imapMailbox} every ${this.imapPollMs}ms.`,
      );
    } else {
      console.log(
        'Delivery tracking disabled. Set IMAP_HOST, IMAP_PORT, IMAP_USER and IMAP_PASS to measure inbox arrival.',
      );
    }

    console.log(`Mail checker started. Sending to ${this.target} every 30s.`);
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }

    if (this.deliveryTimer) {
      clearInterval(this.deliveryTimer);
      this.deliveryTimer = null;
    }
  }

  getStatus(): MailCheckStatus {
    return {
      totalSent: this.sendIndex,
      successCount: this.successCount,
      failCount: this.failCount,
      startedAt: this.startedAt,
      lastAttemptAt: this.lastAttemptAt,
      lastSuccessAt: this.lastSuccessAt,
      lastError: this.lastError,
      trackingEnabled: this.isDeliveryTrackingEnabled(),
      pendingCount: this.pendingDeliveries.size,
      receivedCount: this.deliverySamples.length,
      lastReceivedAt: this.lastReceivedAt,
      ratios: this.getRatioStats(),
      delayStats: this.getDelayStats(),
      smtpHost: this.smtpHost,
      smtpPort: this.smtpPort,
      target: this.target,
    };
  }

  getStatusPage(): string {
    const status = this.getStatus();

    return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta http-equiv="refresh" content="5" />
    <title>Mail Checker Status</title>
    <style>
      body { font-family: Segoe UI, Arial, sans-serif; margin: 24px; background: #f7fafc; color: #1a202c; }
      .card { max-width: 680px; background: #fff; border-radius: 12px; padding: 20px; box-shadow: 0 4px 16px rgba(0,0,0,0.08); }
      h1 { margin-top: 0; }
      table { border-collapse: collapse; width: 100%; }
      td { padding: 8px 0; border-bottom: 1px solid #edf2f7; }
      td:first-child { font-weight: 600; width: 220px; }
      .ok { color: #2f855a; }
      .err { color: #c53030; }
    </style>
  </head>
  <body>
    <div class="card">
      <h1>SMTP Mail Checker</h1>
      <table>
        <tr><td>SMTP Host</td><td>${status.smtpHost}</td></tr>
        <tr><td>SMTP Port</td><td>${status.smtpPort}</td></tr>
        <tr><td>Target</td><td>${status.target}</td></tr>
        <tr><td>Started At</td><td>${status.startedAt}</td></tr>
        <tr><td>Total Sent</td><td>${status.totalSent}</td></tr>
        <tr><td class="ok">Success</td><td class="ok">${status.successCount}</td></tr>
        <tr><td class="err">Failed</td><td class="err">${status.failCount}</td></tr>
        <tr><td>Last Attempt</td><td>${status.lastAttemptAt ?? '-'}</td></tr>
        <tr><td>Last Success</td><td>${status.lastSuccessAt ?? '-'}</td></tr>
        <tr><td>Tracking Enabled</td><td>${status.trackingEnabled}</td></tr>
        <tr><td>Pending Delivery</td><td>${status.pendingCount}</td></tr>
        <tr><td>Received Samples</td><td>${status.receivedCount}</td></tr>
        <tr><td>Sent Success / Total</td><td>${status.ratios.sentSuccess}</td></tr>
        <tr><td>Received / Sent</td><td>${status.ratios.receivedOverSent}</td></tr>
        <tr><td>Last Received</td><td>${status.lastReceivedAt ?? '-'}</td></tr>
        <tr><td>Delay Avg</td><td>${this.formatMetric(status.delayStats.averageMs)}</td></tr>
        <tr><td>Delay 1% Low Avg</td><td>${this.formatMetric(status.delayStats.low1PercentAverageMs)}</td></tr>
        <tr><td>Delay P50</td><td>${this.formatMetric(status.delayStats.p50Ms)}</td></tr>
        <tr><td>Delay P95</td><td>${this.formatMetric(status.delayStats.p95Ms)}</td></tr>
        <tr><td>Delay P99</td><td>${this.formatMetric(status.delayStats.p99Ms)}</td></tr>
        <tr><td>Delay Max</td><td>${this.formatMetric(status.delayStats.maxMs)}</td></tr>
        <tr><td>Last Error</td><td>${status.lastError ?? '-'}</td></tr>
      </table>
      <p>Auto refresh: 5s</p>
    </div>
  </body>
</html>`;
  }

  private validateConfig(): void {
    const missing: string[] = [];

    if (!this.smtpHost) missing.push('SMTP_HOST');
    if (!this.smtpPort || Number.isNaN(this.smtpPort)) missing.push('SMTP_PORT');
    if (!this.smtpUser) missing.push('SMTP_USER');
    if (!this.smtpPass) missing.push('SMTP_PASS');
    if (!this.smtpFrom) missing.push('SMTP_FROM');
    if (!this.target) missing.push('TARGET');

    if (missing.length > 0) {
      throw new Error(`Missing .env configuration: ${missing.join(', ')}`);
    }
  }

  private async sendCheckMail(): Promise<void> {
    if (this.isSending) {
      console.log('Previous mail send still in progress. Skipping this tick.');
      return;
    }

    this.isSending = true;
    this.sendIndex += 1;
    this.lastAttemptAt = new Date().toISOString();

    const traceId = randomUUID();
    const pendingDelivery: PendingDelivery = {
      traceId,
      sentAt: this.lastAttemptAt,
      sentAtMs: Date.parse(this.lastAttemptAt),
      subject: `${this.deliveryPrefix} #${this.sendIndex}] SMTP Health Check`,
    };

    const text = [
      `Mail checker ping #${this.sendIndex}`,
      `Trace ID: ${traceId}`,
      `Time: ${pendingDelivery.sentAt}`,
      `Host: ${this.smtpHost}:${this.smtpPort}`,
    ].join('\n');

    try {
      await this.transporter.sendMail({
        from: this.smtpFrom,
        to: this.target,
        subject: pendingDelivery.subject,
        headers: {
          'X-Mail-Check-Id': traceId,
          'X-Mail-Check-Sent-At': pendingDelivery.sentAt,
        },
        text,
      });

      this.successCount += 1;
      this.lastSuccessAt = new Date().toISOString();
      this.lastError = null;
      this.pendingDeliveries.set(traceId, pendingDelivery);

      this.logStatus('SUCCESS');
    } catch (error) {
      this.failCount += 1;
      this.lastError = error instanceof Error ? error.message : 'Unknown error';

      this.logStatus('FAILED');
    } finally {
      this.isSending = false;
    }
  }

  private async pollInboxForDelivery(): Promise<void> {
    if (!this.isDeliveryTrackingEnabled() || this.isPollingInbox) {
      return;
    }

    this.isPollingInbox = true;

    const client = new ImapFlow({
      host: this.imapHost,
      port: this.imapPort,
      secure: this.imapSecure,
      logger: this.imapDebug ? undefined : false,
      emitLogs: this.imapDebug,
      logRaw: this.imapDebug,
      auth: {
        user: this.imapUser,
        pass: this.imapPass,
      },
    });

    try {
      await client.connect();
      const lock = await client.getMailboxLock(this.imapMailbox);

      try {
        const messages = await client.fetchAll(
          {
            uid: `${this.lastScannedUid + 1}:*`,
            to: this.target,
            subject: this.deliveryPrefix,
          },
          {
            uid: true,
            internalDate: true,
            headers: ['x-mail-check-id'],
          },
          { uid: true },
        );

        for (const message of messages) {
          this.lastScannedUid = Math.max(this.lastScannedUid, message.uid);

          const traceId = this.readHeader(message.headers, 'x-mail-check-id');
          if (!traceId) {
            continue;
          }

          const pendingDelivery = this.pendingDeliveries.get(traceId);
          if (!pendingDelivery) {
            continue;
          }

          const receivedAt = new Date(message.internalDate ?? Date.now()).toISOString();
          const delayMs = Math.max(
            0,
            Date.parse(receivedAt) - pendingDelivery.sentAtMs,
          );

          this.pendingDeliveries.delete(traceId);
          this.lastReceivedAt = receivedAt;
          this.deliverySamples.push({
            traceId,
            subject: pendingDelivery.subject,
            sentAt: pendingDelivery.sentAt,
            receivedAt,
            delayMs,
          });

          this.logDeliveredMail(
            pendingDelivery.subject,
            traceId,
            pendingDelivery.sentAt,
            receivedAt,
            delayMs,
          );

          if (this.deliverySamples.length > this.maxSamples) {
            this.deliverySamples.splice(0, this.deliverySamples.length - this.maxSamples);
          }
        }
      } finally {
        lock.release();
      }
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : 'Unknown IMAP error';
      this.logStatus('FAILED');
    } finally {
      this.isPollingInbox = false;
      await client.logout().catch(() => undefined);
    }
  }

  private isDeliveryTrackingEnabled(): boolean {
    return Boolean(
      this.imapHost &&
        this.imapPort &&
        !Number.isNaN(this.imapPort) &&
        this.imapUser &&
        this.imapPass,
    );
  }

  private getDelayStats(): DelayStats {
    if (this.deliverySamples.length === 0) {
      return {
        sampleCount: 0,
        averageMs: null,
        low1PercentAverageMs: null,
        minMs: null,
        p50Ms: null,
        p95Ms: null,
        p99Ms: null,
        maxMs: null,
      };
    }

    const delays = this.deliverySamples
      .map((sample) => sample.delayMs)
      .sort((left, right) => left - right);

    const total = delays.reduce((sum, value) => sum + value, 0);

    return {
      sampleCount: delays.length,
      averageMs: Math.round(total / delays.length),
      low1PercentAverageMs: this.getTopPercentAverage(delays, 0.01),
      minMs: delays[0],
      p50Ms: this.getPercentile(delays, 0.5),
      p95Ms: this.getPercentile(delays, 0.95),
      p99Ms: this.getPercentile(delays, 0.99),
      maxMs: delays[delays.length - 1],
    };
  }

  private getRatioStats(): RatioStats {
    return {
      sentSuccess: `${this.successCount}/${this.sendIndex}`,
      receivedOverSent: `${this.deliverySamples.length}/${this.sendIndex}`,
    };
  }

  private getPercentile(values: number[], percentile: number): number {
    const index = Math.max(0, Math.ceil(values.length * percentile) - 1);
    return values[index];
  }

  private getTopPercentAverage(values: number[], ratio: number): number {
    const size = Math.max(1, Math.ceil(values.length * ratio));
    const topSlice = values.slice(values.length - size);
    const total = topSlice.reduce((sum, value) => sum + value, 0);
    return Math.round(total / topSlice.length);
  }

  private readHeader(headers: Buffer | undefined, key: string): string | null {
    if (!headers) {
      return null;
    }

    const text = headers.toString('utf8');
    const regex = new RegExp(`^${key}:\\s*(.+)$`, 'im');
    const match = text.match(regex);

    return match?.[1]?.trim() ?? null;
  }

  private formatMetric(value: number | null): string {
    if (value === null) {
      return '-';
    }

    if (value < 1000) {
      return `${value} ms`;
    }

    return `${(value / 1000).toFixed(2)} s`;
  }

  private logStatus(result: 'SUCCESS' | 'FAILED'): void {
    const ratios = this.getRatioStats();
    const delayStats = this.getDelayStats();

    console.log(
      `[${result}] sentSuccess=${ratios.sentSuccess}, receivedOverSent=${ratios.receivedOverSent}, avgDelay=${this.formatMetric(delayStats.averageMs)}, low1Avg=${this.formatMetric(delayStats.low1PercentAverageMs)}, failed=${this.failCount}, pending=${this.pendingDeliveries.size}, lastError=${this.lastError ?? '-'}`,
    );
  }

  private logDeliveredMail(
    subject: string,
    traceId: string,
    sentAt: string,
    receivedAt: string,
    delayMs: number,
  ): void {
    console.log(
      `[DELIVERED] subject="${subject}", traceId=${traceId}, sentAt=${sentAt}, receivedAt=${receivedAt}, deliveryDelay=${this.formatMetric(delayMs)}`,
    );
  }
}
