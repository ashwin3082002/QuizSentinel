import type {
  AnswerEntity,
  AnyRoleKey,
  AssessmentEntity,
  AssessmentQuestionEntity,
  AssessmentSectionEntity,
  CandidateAssignmentEntity,
  ExamSessionEntity,
  FileAttachmentEntity,
  IntegrationConfigurationEntity,
  NotificationEntity,
  OrganizationEntity,
  OrganizationMembershipEntity,
  PaginationQuery,
  PermissionGrant,
  ProctoringEventEntity,
  QuestionCategoryEntity,
  QuestionEntity,
  QuestionVersionEntity,
  ResultEntity,
  RoleEntity,
  SebSessionDataEntity,
  SubmissionEntity,
  UserEntity,
} from '@quizsentinel/contracts';

export interface TenantContextView {
  readonly orgId: string;
  readonly actorUserId: string;
  readonly roles: readonly AnyRoleKey[];
  readonly customPermissions?: readonly PermissionGrant[];
  readonly sessionId: string;
  readonly sessionEpoch: number;
  readonly traceId: string;
}

export interface CursorPage<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
}

export interface UnitOfWorkPort {
  runInTenantTransaction<T>(ctx: TenantContextView, fn: () => Promise<T>): Promise<T>;
}

export interface OrganizationRepositoryPort {
  findById(ctx: TenantContextView, orgId: string): Promise<OrganizationEntity | null>;
  findBySlug(slug: string): Promise<OrganizationEntity | null>;
  update(ctx: TenantContextView, org: OrganizationEntity): Promise<OrganizationEntity>;
}

export interface PlatformAdminRepositoryPort {
  createOrganization(org: OrganizationEntity): Promise<OrganizationEntity>;
  listOrganizations(query: PaginationQuery): Promise<CursorPage<OrganizationEntity>>;
  suspendOrganization(orgId: string): Promise<void>;
  upsertPlatformIntegrationConfig(
    config: IntegrationConfigurationEntity,
  ): Promise<IntegrationConfigurationEntity>;
}

export interface UserRepositoryPort {
  findById(userId: string): Promise<UserEntity | null>;
  findByEmailHmac(emailHmac: string): Promise<UserEntity | null>;
  findByExternalSubject(provider: string, subject: string): Promise<UserEntity | null>;
  save(user: UserEntity): Promise<UserEntity>;
  incrementSessionEpoch(userId: string): Promise<number>;
}

export interface MembershipRepositoryPort {
  findByUserAndOrg(userId: string, orgId: string): Promise<OrganizationMembershipEntity | null>;
  listByUser(userId: string): Promise<readonly OrganizationMembershipEntity[]>;
  listByOrg(
    ctx: TenantContextView,
    query: PaginationQuery,
  ): Promise<CursorPage<OrganizationMembershipEntity>>;
  save(
    ctx: TenantContextView,
    membership: OrganizationMembershipEntity,
  ): Promise<OrganizationMembershipEntity>;
  findByInviteTokenHash(tokenHash: string): Promise<OrganizationMembershipEntity | null>;
}

export interface CategoryRepositoryPort {
  listByOrg(ctx: TenantContextView): Promise<readonly QuestionCategoryEntity[]>;
  save(ctx: TenantContextView, category: QuestionCategoryEntity): Promise<QuestionCategoryEntity>;
  delete(ctx: TenantContextView, categoryId: string): Promise<void>;
}

export interface QuestionRepositoryPort {
  findById(ctx: TenantContextView, questionId: string): Promise<QuestionEntity | null>;
  list(
    ctx: TenantContextView,
    filter: PaginationQuery & { categoryId?: string; status?: string; search?: string },
  ): Promise<CursorPage<QuestionEntity>>;
  saveQuestionAndVersion(
    ctx: TenantContextView,
    question: QuestionEntity,
    version: QuestionVersionEntity,
  ): Promise<{ question: QuestionEntity; version: QuestionVersionEntity }>;
  findVersionById(ctx: TenantContextView, versionId: string): Promise<QuestionVersionEntity | null>;
  listVersions(ctx: TenantContextView, questionId: string): Promise<readonly QuestionVersionEntity[]>;
}

export interface AssessmentRepositoryPort {
  findById(ctx: TenantContextView, assessmentId: string): Promise<AssessmentEntity | null>;
  list(ctx: TenantContextView, query: PaginationQuery): Promise<CursorPage<AssessmentEntity>>;
  save(ctx: TenantContextView, assessment: AssessmentEntity): Promise<AssessmentEntity>;
  listSections(
    ctx: TenantContextView,
    assessmentId: string,
  ): Promise<readonly AssessmentSectionEntity[]>;
  saveSection(
    ctx: TenantContextView,
    section: AssessmentSectionEntity,
  ): Promise<AssessmentSectionEntity>;
  listAssessmentQuestions(
    ctx: TenantContextView,
    assessmentId: string,
  ): Promise<readonly AssessmentQuestionEntity[]>;
  replaceSectionItems(
    ctx: TenantContextView,
    assessmentId: string,
    sectionId: string,
    items: readonly AssessmentQuestionEntity[],
  ): Promise<void>;
}

export interface AssignmentRepositoryPort {
  findForCandidate(
    ctx: TenantContextView,
    assessmentId: string,
    candidateUserId: string,
  ): Promise<CandidateAssignmentEntity | null>;
  listByAssessment(
    ctx: TenantContextView,
    assessmentId: string,
    query: PaginationQuery,
  ): Promise<CursorPage<CandidateAssignmentEntity>>;
  upsertMany(
    ctx: TenantContextView,
    assignments: readonly CandidateAssignmentEntity[],
  ): Promise<void>;
}

export interface ExamSessionRepositoryPort {
  findById(ctx: TenantContextView, sessionId: string): Promise<ExamSessionEntity | null>;
  listByAssessment(
    ctx: TenantContextView,
    assessmentId: string,
  ): Promise<readonly ExamSessionEntity[]>;
  countByAssessment(ctx: TenantContextView, assessmentId: string): Promise<number>;
  save(ctx: TenantContextView, session: ExamSessionEntity): Promise<ExamSessionEntity>;
  saveWithCas(
    ctx: TenantContextView,
    session: ExamSessionEntity,
    expectedVersion: number,
  ): Promise<boolean>;
}

export interface AnswerRepositoryPort {
  listBySession(ctx: TenantContextView, sessionId: string): Promise<readonly AnswerEntity[]>;
  upsertBatch(ctx: TenantContextView, answers: readonly AnswerEntity[]): Promise<void>;
}

export interface SubmissionRepositoryPort {
  commitSubmissionAtomic(
    ctx: TenantContextView,
    input: {
      session: ExamSessionEntity;
      expectedSessionVersion: number;
      submission: SubmissionEntity;
    },
  ): Promise<{ submission: SubmissionEntity; deduplicated: boolean }>;
  findBySessionId(ctx: TenantContextView, sessionId: string): Promise<SubmissionEntity | null>;
  findById(ctx: TenantContextView, submissionId: string): Promise<SubmissionEntity | null>;
  updateGradingStatus(
    ctx: TenantContextView,
    submissionId: string,
    status: SubmissionEntity['grading_status'],
  ): Promise<void>;
}

export interface ResultRepositoryPort {
  findBySubmissionId(ctx: TenantContextView, submissionId: string): Promise<ResultEntity | null>;
  listByAssessment(
    ctx: TenantContextView,
    assessmentId: string,
    query: PaginationQuery,
  ): Promise<CursorPage<ResultEntity>>;
  save(ctx: TenantContextView, result: ResultEntity): Promise<ResultEntity>;
}

export interface ProctoringEventRepositoryPort {
  appendBatch(ctx: TenantContextView, events: readonly ProctoringEventEntity[]): Promise<void>;
  listBySession(
    ctx: TenantContextView,
    sessionId: string,
  ): Promise<readonly ProctoringEventEntity[]>;
}

export interface SebSessionRepositoryPort {
  findBySessionId(ctx: TenantContextView, sessionId: string): Promise<SebSessionDataEntity | null>;
  findByChallengeNonce(nonce: string): Promise<SebSessionDataEntity | null>;
  save(ctx: TenantContextView, record: SebSessionDataEntity): Promise<SebSessionDataEntity>;
}

export interface IntegrationConfigRepositoryPort {
  listEffectiveForOrg(
    ctx: TenantContextView,
  ): Promise<readonly IntegrationConfigurationEntity[]>;
  findPlatformDefault(category: string): Promise<IntegrationConfigurationEntity | null>;
  upsertOrgConfig(
    ctx: TenantContextView,
    config: IntegrationConfigurationEntity,
  ): Promise<IntegrationConfigurationEntity>;
}

export interface FileAttachmentRepositoryPort {
  findById(ctx: TenantContextView, fileId: string): Promise<FileAttachmentEntity | null>;
  save(ctx: TenantContextView, file: FileAttachmentEntity): Promise<FileAttachmentEntity>;
}

export interface NotificationRepositoryPort {
  save(ctx: TenantContextView, notification: NotificationEntity): Promise<NotificationEntity>;
  listByRecipient(
    ctx: TenantContextView,
    recipientUserId: string,
    query: PaginationQuery,
  ): Promise<CursorPage<NotificationEntity>>;
}

export interface RoleRepositoryPort {
  listRolesByOrg(ctx: TenantContextView): Promise<readonly RoleEntity[]>;
  findById(ctx: TenantContextView, roleId: string): Promise<RoleEntity | null>;
  findByKey(ctx: TenantContextView, roleKey: string): Promise<RoleEntity | null>;
  createCustomRole(ctx: TenantContextView, role: RoleEntity): Promise<RoleEntity>;
  updateCustomRole(ctx: TenantContextView, role: RoleEntity): Promise<RoleEntity>;
  deleteCustomRole(ctx: TenantContextView, roleId: string): Promise<void>;
  countMembersAssignedToRole(ctx: TenantContextView, roleId: string): Promise<number>;
}
