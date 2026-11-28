import type {
  AuditLogEntity,
  CodingSpecSchema,
  ConfigEntry,
  SebConfigTemplateSchema,
  SebVerifyRequest,
} from '@quizsentinel/contracts';
import type { z } from 'zod';
import type { TenantContextView } from './repositories.js';

export type CodingSpec = z.infer<typeof CodingSpecSchema>;
export type SebConfigTemplate = z.infer<typeof SebConfigTemplateSchema>;

export interface CodeExecutionRequest {
  readonly language: string;
  readonly sourceCode: string;
  readonly spec: CodingSpec;
  readonly customStdin?: string;
}

export interface CodeTestCaseResult {
  readonly testId: string;
  readonly passed: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly durationMs: number;
}

export interface CodeExecutionPort {
  executeBatch(request: CodeExecutionRequest): Promise<{
    results: readonly CodeTestCaseResult[];
    timedOut: boolean;
  }>;
}

export interface PdfRenderPort {
  renderScorecard(input: {
    orgName: string;
    assessmentTitle: string;
    candidateLabel: string;
    rawScore: number;
    maxScore: number;
    percentage: number;
    passed: boolean;
    submittedAtIso: string;
  }): Promise<Uint8Array>;
}

export interface AiTextPort {
  generateAdvisoryDraft(input: {
    prompt: string;
    rubricSummary: string;
    candidateResponseDelimited: string;
  }): Promise<{ suggestedScore: number; rationale: string }>;
}

export interface AiVisionPort {
  analyzeSnapshot(input: {
    imageBytes: Uint8Array;
    mimeType: string;
  }): Promise<{ advisoryFlags: readonly string[]; confidence: number }>;
}

export interface ResolvedConfigValue<T> {
  readonly value: T;
  readonly source: 'platform_default' | 'org_override' | 'floor_clamped';
}

export interface ConfigResolutionPort {
  resolve<T>(ctx: TenantContextView, key: string): Promise<ResolvedConfigValue<T>>;
  validateOrgOverride(
    ctx: TenantContextView,
    entry: ConfigEntry,
    candidateValue: unknown,
  ): Promise<{ valid: boolean; reason?: string }>;
}

export interface AuditLogPort {
  append(
    ctx: TenantContextView | null,
    entry: Omit<AuditLogEntity, 'id' | 'prev_hash' | 'entry_hash'>,
  ): Promise<AuditLogEntity>;
  verifyChain(ctx: TenantContextView, fromMs: number, toMs: number): Promise<boolean>;
}

export interface SebConfigPort {
  generateDynamicPlist(params: {
    startUrl: string;
    template: SebConfigTemplate;
  }): { xml: string; configKeyHash: string };
}

export interface SebVerifierPort {
  verifyRequest(params: {
    request: SebVerifyRequest;
    expectedConfigKeyHash: string;
    expectedTicket: string;
    expectedNonce: string;
    headerConfigKeyHash?: string;
    headerBekHash?: string;
    headerRequestUrl?: string;
    allowedBekHashes?: readonly string[];
    validationMode: 'dynamic_ck' | 'static_ck_bek';
  }): Promise<{ verified: boolean; reason?: string }>;
}

export interface LoggerPort {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export interface MetricsPort {
  incrementCounter(name: string, labels?: Record<string, string>, value?: number): void;
  observeHistogram(name: string, valueMs: number, labels?: Record<string, string>): void;
}

export interface TracerPort {
  withSpan<T>(name: string, fn: () => Promise<T>): Promise<T>;
}

export interface SafeHttpResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly bodyText: string;
}

export interface SafeHttpClientPort {
  request(options: {
    url: string;
    method: 'GET' | 'POST' | 'PUT';
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
  }): Promise<SafeHttpResponse>;
}
