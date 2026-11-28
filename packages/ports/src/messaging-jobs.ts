export type DomainJobName =
  | 'grading.evaluateSubmission'
  | 'grading.executeCodeBatch'
  | 'grading.regradeAssessment'
  | 'session.sweepExpired'
  | 'assessment.activateWindow'
  | 'analytics.computeItemStats'
  | 'bank.importQti'
  | 'export.generateScorecards'
  | 'file.scanMalware'
  | 'notification.dispatchEmail';

export interface MailMessage {
  readonly to: string;
  readonly from: string;
  readonly replyTo?: string;
  readonly subject: string;
  readonly html: string;
  readonly text: string;
}

export interface MailerPort {
  send(message: MailMessage): Promise<{ messageId: string }>;
  verifyConfiguration(): Promise<{ ok: boolean; reason?: string }>;
}

export interface PushNotificationPort {
  send(params: {
    recipientUserId: string;
    title: string;
    body: string;
    data?: Record<string, string>;
  }): Promise<void>;
}

export interface JobEnqueueOptions {
  readonly delaySeconds?: number;
  readonly idempotencyKey?: string;
  readonly maxAttempts?: number;
}

export interface JobStatusRecord {
  readonly jobId: string;
  readonly name: DomainJobName;
  readonly state: 'queued' | 'running' | 'completed' | 'failed';
  readonly attempts: number;
  readonly error?: string;
}

export interface JobQueuePort {
  enqueue<TPayload extends Record<string, unknown>>(
    jobName: DomainJobName,
    payload: TPayload,
    options?: JobEnqueueOptions,
  ): Promise<{ jobId: string }>;
  getJobStatus(jobId: string): Promise<JobStatusRecord | null>;
}

export interface SchedulerPort {
  registerCron(name: string, cronExpr: string, jobName: DomainJobName): Promise<void>;
  unregisterCron(name: string): Promise<void>;
}

export interface RealtimeMessage {
  readonly seq: number;
  readonly channel: string;
  readonly eventType: string;
  readonly payload: Record<string, unknown>;
  readonly timestampMs: number;
}

export interface RealtimeBusPort {
  issueSubscriptionCredentials(params: {
    orgId: string;
    channel: string;
    actorUserId: string;
    ttlSeconds: number;
  }): Promise<{ mode: 'ws' | 'sse' | 'delta_sync'; endpoint: string; token: string }>;
  publish(channel: string, eventType: string, payload: Record<string, unknown>): Promise<number>;
  getDeltaSince(channel: string, sinceSeq: number): Promise<readonly RealtimeMessage[]>;
}

export interface EventBusPort {
  publishOutboxEvent(params: {
    orgId: string | null;
    eventType: string;
    payload: Record<string, unknown>;
  }): Promise<void>;
}
