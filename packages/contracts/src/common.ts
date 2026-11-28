import { z } from 'zod';

export const UuidSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'Invalid UUID');

export const TimestampMsSchema = z.number().int().nonnegative();

export const SlugSchema = z
  .string()
  .min(2)
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Invalid lowercase slug');

export const Sha256HexSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, 'Invalid SHA-256 hex digest');

export const HexColorSchema = z
  .string()
  .regex(/^#[0-9a-fA-F]{6}$/, 'Invalid 6-digit hex color');

export const PaginationQuerySchema = z
  .object({
    cursor: z.string().min(1).max(256).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
  })
  .strict();

export type PaginationQuery = z.infer<typeof PaginationQuerySchema>;

export function createCursorPageSchema<T extends z.ZodTypeAny>(itemSchema: T) {
  return z
    .object({
      items: z.array(itemSchema),
      next_cursor: z.string().nullable(),
      has_more: z.boolean(),
    })
    .strict();
}

export const QuestionTypeSchema = z.enum([
  'mcq_single',
  'msq_multi',
  'true_false',
  'short_answer',
  'long_answer',
  'coding',
  'file_upload',
]);
export type QuestionType = z.infer<typeof QuestionTypeSchema>;

export const DifficultySchema = z.enum(['easy', 'medium', 'hard', 'expert']);
export type Difficulty = z.infer<typeof DifficultySchema>;

export const QuestionStatusSchema = z.enum(['draft', 'active', 'archived']);
export type QuestionStatus = z.infer<typeof QuestionStatusSchema>;

export const AssessmentLifecycleStateSchema = z.enum([
  'draft',
  'published',
  'scheduled',
  'active',
  'completed',
  'archived',
]);
export type AssessmentLifecycleState = z.infer<typeof AssessmentLifecycleStateSchema>;

export const NavigationModeSchema = z.enum(['free', 'sequential', 'section_locked']);
export type NavigationMode = z.infer<typeof NavigationModeSchema>;

export const SebValidationModeSchema = z.enum(['dynamic_ck', 'static_ck_bek']);
export type SebValidationMode = z.infer<typeof SebValidationModeSchema>;

export const SebUnsupportedOsPolicySchema = z.enum([
  'BLOCK_STRICT',
  'LAB_DEVICE_REQUIRED',
  'FALLBACK_BROWSER_PROCTORED',
]);
export type SebUnsupportedOsPolicy = z.infer<typeof SebUnsupportedOsPolicySchema>;

export const ResultReleaseModeSchema = z.enum([
  'immediate_on_submit',
  'after_window_close',
  'manual_release',
]);
export type ResultReleaseMode = z.infer<typeof ResultReleaseModeSchema>;

export const MsqPartialCreditModeSchema = z.enum([
  'all_or_nothing',
  'partial_without_penalty',
  'partial_with_penalty',
]);
export type MsqPartialCreditMode = z.infer<typeof MsqPartialCreditModeSchema>;

export const ErrataRuleTypeSchema = z.enum([
  'accept_additional_option',
  'void_question_full_credit',
  'void_question_drop_from_total',
]);
export type ErrataRuleType = z.infer<typeof ErrataRuleTypeSchema>;

export const ScanStatusSchema = z.enum(['PENDING_SCAN', 'CLEAN', 'QUARANTINED']);
export type ScanStatus = z.infer<typeof ScanStatusSchema>;

/**
 * Advisory proctoring actions only.
 * AUTO_FAIL and AUTO_ZERO_SCORE are architecturally barred (VETO-05).
 */
export const ProctoringActionSchema = z.enum([
  'LOG_ONLY',
  'CANDIDATE_WARNING',
  'FLAG_FOR_REVIEW',
  'PAUSE_FOR_PROCTOR_UNLOCK',
]);
export type ProctoringAction = z.infer<typeof ProctoringActionSchema>;

export const ProctoringSeveritySchema = z.enum(['info', 'low', 'medium', 'high']);
export type ProctoringSeverity = z.infer<typeof ProctoringSeveritySchema>;

export const ProctoringSourceSchema = z.enum([
  'seb',
  'browser',
  'server',
  'webcam_ai',
  'invigilator',
]);
export type ProctoringSource = z.infer<typeof ProctoringSourceSchema>;

export const OverridePolicySchema = z.enum(['optional', 'required', 'not_allowed']);
export type OverridePolicy = z.infer<typeof OverridePolicySchema>;
