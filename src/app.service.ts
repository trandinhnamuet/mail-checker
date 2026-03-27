import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { createTransport, Transporter } from 'nodemailer';

type MailCheckStatus = {
  totalSent: number;
  successCount: number;
  failCount: number;
  startedAt: string;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastError: string | null;
  smtpHost: string;
  smtpPort: number;
  target: string;
};

@Injectable()
export class AppService implements OnModuleInit, OnModuleDestroy {
  private readonly intervalMs = 30_000;
  private readonly startedAt = new Date().toISOString();
  private readonly isEnabled = process.env.MAIL_CHECK_ENABLED !== 'false';
  private transporter!: Transporter;
  private timer: NodeJS.Timeout | null = null;
  private isSending = false;
  private sendIndex = 0;
  private successCount = 0;
  private failCount = 0;
  private lastAttemptAt: string | null = null;
  private lastSuccessAt: string | null = null;
  private lastError: string | null = null;

  private readonly smtpHost = process.env.SMTP_HOST ?? '';
  private readonly smtpPort = Number(process.env.SMTP_PORT ?? 465);
  private readonly smtpUser = process.env.SMTP_USER ?? '';
  private readonly smtpPass = process.env.SMTP_PASS ?? '';
  private readonly smtpFrom = process.env.SMTP_FROM ?? this.smtpUser;
  private readonly target = process.env.TARGET ?? '';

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

    console.log(`Mail checker started. Sending to ${this.target} every 30s.`);
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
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

    const subject = `[MAIL-CHECK #${this.sendIndex}] SMTP Health Check`;
    const text = [
      `Mail checker ping #${this.sendIndex}`,
      `Time: ${this.lastAttemptAt}`,
      `Host: ${this.smtpHost}:${this.smtpPort}`,
    ].join('\n');

    try {
      await this.transporter.sendMail({
        from: this.smtpFrom,
        to: this.target,
        subject,
        text,
      });

      this.successCount += 1;
      this.lastSuccessAt = new Date().toISOString();
      this.lastError = null;

      this.logStatus('SUCCESS');
    } catch (error) {
      this.failCount += 1;
      this.lastError = error instanceof Error ? error.message : 'Unknown error';

      this.logStatus('FAILED');
    } finally {
      this.isSending = false;
    }
  }

  private logStatus(result: 'SUCCESS' | 'FAILED'): void {
    console.log(
      `[${result}] sent=${this.sendIndex}, success=${this.successCount}, failed=${this.failCount}, lastError=${this.lastError ?? '-'} `,
    );
  }
}
