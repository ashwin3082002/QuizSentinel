import { createHash, randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import {
  Argon2PasswordHasher,
  CodeExecutionAdapter,
  EnvelopeCryptoAdapter,
  InMemoryOrLocalObjectStorageAdapter,
  MailerAdapter,
  MalwareScannerAdapter,
  PortableAuthAdapter,
  RealtimeBusAdapter,
  TotpMfaProvider,
  UserDekRegistry,
  createPostgresAdapter,
  createPostgresRoleRepository,
} from '@quizsentinel/adapters';
import { createApiApp } from '@quizsentinel/api';
import type { ApiDeps } from '@quizsentinel/api';
import type { UserEntity } from '@quizsentinel/contracts';
import { generateUuidV7 } from '@quizsentinel/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const BASE_TS = Date.now();
const EICAR_BYTES = new TextEncoder().encode(
  'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*',
);

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function jsonHeaders(token?: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
}

describe('API Question Bank, Media Scan Gate, Assessments & Lifecycle (Hono + PGlite)', () => {
  let now = BASE_TS;
  let deps: ApiDeps;
  let app: ReturnType<typeof createApiApp>;

  let orgAId = '';
  let orgBId = '';
  let adminAToken = '';
  let adminBToken = '';
  let readerToken = '';
  let candidateUserId = '';
  let candidateToken = '';
  let cleanFileId = '';
  let parentCatId = '';
  let childCatId = '';
  let question1Id = '';
  let archivedQuestionId = '';
  let assessmentId = '';
  let sectionId = '';

  beforeAll(async () => {
    const pg = await createPostgresAdapter(new PGlite());
    const rolesRepo = await createPostgresRoleRepository(pg);
    const crypto = new EnvelopeCryptoAdapter(
      [{ keyId: 'kek-v1', keyVersion: 1, keyMaterial: randomBytes(32) }],
      'kek-v1',
    );
    const userDeks = new UserDekRegistry(crypto);
    const auth = new PortableAuthAdapter(randomBytes(32), pg.sessions);
    const hasher = new Argon2PasswordHasher({ memoryKiB: 1024, iterations: 1, parallelism: 1 });
    const totp = new TotpMfaProvider();
    const storage = new InMemoryOrLocalObjectStorageAdapter();
    const scanner = new MalwareScannerAdapter();
    const mailer = new MailerAdapter({ verifiedSenderDomains: [] });
    const realtime = new RealtimeBusAdapter();
    const codeRunner = new CodeExecutionAdapter({
      mode: 'local',
      evaluator: async () => ({ stdout: 'ok\n', stderr: '', exitCode: 0 }),
    });

    deps = {
      pg,
      rolesRepo,
      auth,
      hasher,
      totp,
      crypto,
      userDeks,
      storage,
      scanner,
      mailer,
      realtime,
      codeRunner,
      internalJobSecret: 'authoring-test-secret-32-bytes-ok!',
      clock: () => {
        now += 1;
        return now;
      },
      allowDevOpenApi: false,
    };
    app = createApiApp(deps);

    // Seed platform super admin & create Org A + Org B
    const superId = generateUuidV7(now);
    const { userDekId: sDek } = await userDeks.createUserDek();
    const superUser: UserEntity = {
      id: superId,
      external_auth_provider: 'platform',
      external_auth_subject: 'PLATFORM_SUPER_ADMIN',
      email_encrypted: await userDeks.encryptPii(
        sDek,
        'super@authoring.local',
        `${superId}:users:${superId}:1`,
      ),
      email_hmac: crypto.hmacSha256Hex(
        Buffer.from(deps.internalJobSecret, 'utf8'),
        'super@authoring.local',
      ),
      display_name_encrypted: await userDeks.encryptPii(
        sDek,
        'Super',
        `${superId}:users:${superId}:1`,
      ),
      password_hash: await hasher.hash('SuperAuthoring!123'),
      mfa_enabled: false,
      mfa_secret_encrypted: null,
      user_dek_id: sDek,
      session_epoch: 1,
      status: 'active',
      created_at_ms: now,
      updated_at_ms: now,
    };
    await pg.users.save(superUser);
    const superToken = (
      (await (
        await app.request('/api/v1/auth/login', {
          method: 'POST',
          headers: jsonHeaders(),
          body: JSON.stringify({ email: 'super@authoring.local', password: 'SuperAuthoring!123' }),
        })
      ).json()) as { access_token: string }
    ).access_token;

    const createOrg = async (slug: string, adminEmail: string) => {
      const res = await app.request('/api/v1/platform/orgs', {
        method: 'POST',
        headers: jsonHeaders(superToken),
        body: JSON.stringify({ slug, name: `Org ${slug}`, admin_email: adminEmail }),
      });
      const body = (await res.json()) as { organization: { id: string }; admin_user_id: string };
      const u = (await pg.users.findById(body.admin_user_id))!;
      await pg.users.save({ ...u, password_hash: await hasher.hash('AdminPassword!123') });
      const login = (await (
        await app.request('/api/v1/auth/login', {
          method: 'POST',
          headers: jsonHeaders(),
          body: JSON.stringify({ email: adminEmail, password: 'AdminPassword!123' }),
        })
      ).json()) as { access_token: string };
      return { orgId: body.organization.id, token: login.access_token };
    };

    const orgA = await createOrg('author-org-a', 'admin-a@author.local');
    const orgB = await createOrg('author-org-b', 'admin-b@author.local');
    orgAId = orgA.orgId;
    adminAToken = orgA.token;
    orgBId = orgB.orgId;
    adminBToken = orgB.token;

    // Create custom role without question_answer_keys:read to verify key stripping on GET/export
    await app.request(`/api/v1/orgs/${orgAId}/roles`, {
      method: 'POST',
      headers: jsonHeaders(adminAToken),
      body: JSON.stringify({
        role_key: 'BANK_VIEWER',
        display_name: 'Bank Viewer',
        permissions: [{ resource: 'question_bank', action: 'read' }],
      }),
    });

    const invRes = (await (
      await app.request(`/api/v1/orgs/${orgAId}/invitations`, {
        method: 'POST',
        headers: jsonHeaders(adminAToken),
        body: JSON.stringify({
          invitations: [
            { email: 'viewer@author.local', role_key: 'BANK_VIEWER' },
            { email: 'cand@author.local', role_key: 'CANDIDATE' },
          ],
        }),
      })
    ).json()) as { invitations: Array<{ invite_token: string }> };

    readerToken = (
      (await (
        await app.request('/api/v1/auth/register', {
          method: 'POST',
          headers: jsonHeaders(),
          body: JSON.stringify({
            email: 'viewer@author.local',
            password: 'ViewerPassword!123',
            display_name: 'Viewer',
            org_invite_token: invRes.invitations[0]!.invite_token,
          }),
        })
      ).json()) as { access_token: string }
    ).access_token;

    const candReg = (await (
      await app.request('/api/v1/auth/register', {
        method: 'POST',
        headers: jsonHeaders(),
        body: JSON.stringify({
          email: 'cand@author.local',
          password: 'CandidatePassword!123',
          display_name: 'Candidate',
          org_invite_token: invRes.invitations[1]!.invite_token,
        }),
      })
    ).json()) as { user_id: string; access_token: string };
    candidateUserId = candReg.user_id;
    candidateToken = candReg.access_token;
  });

  afterAll(async () => {
    await deps.pg.pglite.close();
  });

  it('covers media presign, upload verification, EICAR quarantine, and CLEAN object promotion', async () => {
    const cleanBytes = new TextEncoder().encode('fake-png-bytes-clean');
    const cleanHash = sha256(cleanBytes);

    // Presign clean file
    const presignClean = await app.request(`/api/v1/orgs/${orgAId}/media/upload-url`, {
      method: 'POST',
      headers: jsonHeaders(adminAToken),
      body: JSON.stringify({
        purpose: 'question_media',
        filename: 'diagram.png',
        mime_type: 'image/png',
        byte_size: cleanBytes.byteLength,
        sha256_digest: cleanHash,
      }),
    });
    expect(presignClean.status).toBe(201);
    const cleanMeta = (await presignClean.json()) as { file_id: string; object_key: string };
    cleanFileId = cleanMeta.file_id;

    // Confirm before object uploaded -> 404 UPLOADED_OBJECT_NOT_FOUND
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/media/${cleanFileId}/confirm`, {
          method: 'POST',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({ sha256_digest: cleanHash }),
        })
      ).status,
    ).toBe(404);

    // Put object into quarantine
    await deps.storage.putObject({
      key: cleanMeta.object_key,
      body: cleanBytes,
      contentType: 'image/png',
    });

    // Wrong checksum -> 422 CHECKSUM_MISMATCH
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/media/${cleanFileId}/confirm`, {
          method: 'POST',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({ sha256_digest: '0'.repeat(64) }),
        })
      ).status,
    ).toBe(422);

    // Confirm valid clean file -> 200 CLEAN and promoted
    const confirmClean = await app.request(`/api/v1/orgs/${orgAId}/media/${cleanFileId}/confirm`, {
      method: 'POST',
      headers: jsonHeaders(adminAToken),
      body: JSON.stringify({ sha256_digest: cleanHash }),
    });
    expect(confirmClean.status).toBe(200);
    const confirmedBody = (await confirmClean.json()) as { scan_status: string; object_key: string };
    expect(confirmedBody.scan_status).toBe('CLEAN');
    expect(confirmedBody.object_key).toContain('/verified/');

    // Re-confirm -> 409 INVALID_SCAN_STATE
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/media/${cleanFileId}/confirm`, {
          method: 'POST',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({ sha256_digest: cleanHash }),
        })
      ).status,
    ).toBe(409);

    // Missing file -> 404
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/media/${generateUuidV7(BASE_TS)}/confirm`, {
          method: 'POST',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({ sha256_digest: cleanHash }),
        })
      ).status,
    ).toBe(404);

    // EICAR malware file -> 422 QUARANTINED
    const eicarHash = sha256(EICAR_BYTES);
    const presignMalware = (await (
      await app.request(`/api/v1/orgs/${orgAId}/media/upload-url`, {
        method: 'POST',
        headers: jsonHeaders(adminAToken),
        body: JSON.stringify({
          purpose: 'question_media',
          filename: 'eicar.bin',
          mime_type: 'application/octet-stream',
          byte_size: EICAR_BYTES.byteLength,
          sha256_digest: eicarHash,
        }),
      })
    ).json()) as { file_id: string; object_key: string };
    await deps.storage.putObject({
      key: presignMalware.object_key,
      body: EICAR_BYTES,
      contentType: 'application/octet-stream',
    });
    const confirmMalware = await app.request(
      `/api/v1/orgs/${orgAId}/media/${presignMalware.file_id}/confirm`,
      {
        method: 'POST',
        headers: jsonHeaders(adminAToken),
        body: JSON.stringify({ sha256_digest: eicarHash }),
      },
    );
    expect(confirmMalware.status).toBe(422);
    expect(((await confirmMalware.json()) as { scan_status: string }).scan_status).toBe('QUARANTINED');

    // Cross-tenant IDOR attempt by Org B -> 403
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/media/${cleanFileId}/confirm`, {
          method: 'POST',
          headers: jsonHeaders(adminBToken),
          body: JSON.stringify({ sha256_digest: cleanHash }),
        })
      ).status,
    ).toBe(403);
  });

  it('covers categories, questions, immutable versioning, bulk/import/export, XXE block & key stripping', async () => {
    // Categories CRUD + parent validation
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/categories`, {
          method: 'POST',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({
            parent_category_id: generateUuidV7(BASE_TS),
            kind: 'subject',
            name: 'Missing Parent',
            slug: 'missing-parent',
          }),
        })
      ).status,
    ).toBe(404);

    const pCatRes = await app.request(`/api/v1/orgs/${orgAId}/categories`, {
      method: 'POST',
      headers: jsonHeaders(adminAToken),
      body: JSON.stringify({ kind: 'category', name: 'Computer Science', slug: 'cs' }),
    });
    expect(pCatRes.status).toBe(201);
    parentCatId = ((await pCatRes.json()) as { id: string }).id;

    const cCatRes = await app.request(`/api/v1/orgs/${orgAId}/categories`, {
      method: 'POST',
      headers: jsonHeaders(adminAToken),
      body: JSON.stringify({
        parent_category_id: parentCatId,
        kind: 'topic',
        name: 'Graphs',
        slug: 'graphs',
      }),
    });
    expect(cCatRes.status).toBe(201);
    childCatId = ((await cCatRes.json()) as { id: string }).id;

    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/categories`, {
          headers: { authorization: `Bearer ${adminAToken}` },
        })
      ).status,
    ).toBe(200);

    // PATCH category error & happy paths
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/categories/${generateUuidV7(BASE_TS)}`, {
          method: 'PATCH',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({ name: 'Missing' }),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/categories/${childCatId}`, {
          method: 'PATCH',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({ parent_category_id: childCatId }),
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/categories/${childCatId}`, {
          method: 'PATCH',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({ parent_category_id: generateUuidV7(BASE_TS) }),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/categories/${childCatId}`, {
          method: 'PATCH',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({
            parent_category_id: parentCatId,
            kind: 'subject',
            name: 'Graph Theory',
            slug: 'graph-theory',
            sort_order: 2,
          }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/categories/${childCatId}`, {
          method: 'PATCH',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({ name: 'Graph Algorithms' }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/categories/${childCatId}`, {
          method: 'PATCH',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({ sort_order: 2 }),
        })
      ).status,
    ).toBe(200);

    // DELETE category 404 & 200
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/categories/${generateUuidV7(BASE_TS)}`, {
          method: 'DELETE',
          headers: { authorization: `Bearer ${adminAToken}` },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/categories/${childCatId}`, {
          method: 'DELETE',
          headers: { authorization: `Bearer ${adminAToken}` },
        })
      ).status,
    ).toBe(200);

    // Create question with unverified media -> 422
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/questions`, {
          method: 'POST',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({
            question_type: 'mcq_single',
            title_summary: 'Bad Media',
            prompt_body: 'Prompt',
            prompt_file_id: generateUuidV7(BASE_TS),
          }),
        })
      ).status,
    ).toBe(422);

    // Create MCQ question with CLEAN media & answer_key
    const q1Res = await app.request(`/api/v1/orgs/${orgAId}/questions`, {
      method: 'POST',
      headers: jsonHeaders(adminAToken),
      body: JSON.stringify({
        primary_category_id: parentCatId,
        question_type: 'mcq_single',
        difficulty: 'medium',
        title_summary: '=SUM(A1:A2) Formula Cell',
        tag_slugs: ['arrays'],
        prompt_body: 'What is 2 + 2?',
        prompt_file_id: cleanFileId,
        options: [
          { option_id: 'a', label_html: '3' },
          { option_id: 'b', label_html: '4' },
        ],
        answer_key: { correct_option_ids: ['b'] },
      }),
    });
    expect(q1Res.status).toBe(201);
    question1Id = ((await q1Res.json()) as { question: { id: string } }).question.id;

    // Create a second question without answer_key, then archive it
    const q2Res = await app.request(`/api/v1/orgs/${orgAId}/questions`, {
      method: 'POST',
      headers: jsonHeaders(adminAToken),
      body: JSON.stringify({
        question_type: 'short_answer',
        title_summary: 'To Archive',
        prompt_body: 'Explain BFS',
      }),
    });
    archivedQuestionId = ((await q2Res.json()) as { question: { id: string } }).question.id;

    // GET missing question -> 404, PATCH missing -> 404, DELETE missing -> 404, versions missing -> 404
    const missingQId = generateUuidV7(BASE_TS);
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/questions/${missingQId}`, {
          headers: { authorization: `Bearer ${adminAToken}` },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/questions/${missingQId}`, {
          method: 'PATCH',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({ prompt_body: 'x' }),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/questions/${missingQId}`, {
          method: 'DELETE',
          headers: { authorization: `Bearer ${adminAToken}` },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/questions/${missingQId}/versions`, {
          headers: { authorization: `Bearer ${adminAToken}` },
        })
      ).status,
    ).toBe(404);

    // Viewer without question_answer_keys:read sees answer_key: null
    const viewerQ1 = (await (
      await app.request(`/api/v1/orgs/${orgAId}/questions/${question1Id}`, {
        headers: { authorization: `Bearer ${readerToken}` },
      })
    ).json()) as { latest_version: { answer_key: unknown } };
    expect(viewerQ1.latest_version.answer_key).toBeNull();

    // PATCH partial (keeps previous prompt_file_id, answer_key, options) then PATCH full fields
    const patchPartial = await app.request(`/api/v1/orgs/${orgAId}/questions/${question1Id}`, {
      method: 'PATCH',
      headers: jsonHeaders(adminAToken),
      body: JSON.stringify({ prompt_body: 'What is 2 + 2 today?' }),
    });
    expect(patchPartial.status).toBe(200);
    expect(
      ((await patchPartial.json()) as { question: { latest_version_number: number } }).question
        .latest_version_number,
    ).toBe(2);

    const patchFull = await app.request(`/api/v1/orgs/${orgAId}/questions/${question1Id}`, {
      method: 'PATCH',
      headers: jsonHeaders(adminAToken),
      body: JSON.stringify({
        primary_category_id: parentCatId,
        difficulty: 'hard',
        status: 'active',
        title_summary: '=Capital of France',
        tag_slugs: ['geo'],
        prompt_body: 'Capital of France?',
        prompt_file_id: cleanFileId,
        options: [
          { option_id: 'a', label_html: 'Lyon' },
          { option_id: 'b', label_html: 'Paris' },
        ],
        answer_key: { correct_option_ids: ['b'] },
        coding_spec: null,
        grading_rubric: [],
      }),
    });
    expect(patchFull.status).toBe(200);

    const versionsRes = await app.request(`/api/v1/orgs/${orgAId}/questions/${question1Id}/versions`, {
      headers: { authorization: `Bearer ${adminAToken}` },
    });
    expect(versionsRes.status).toBe(200);
    expect(((await versionsRes.json()) as { versions: unknown[] }).versions).toHaveLength(3);

    // PATCH omitting prompt_body preserves prevVersion.prompt_body
    const patchDiffOnly = await app.request(`/api/v1/orgs/${orgAId}/questions/${question1Id}`, {
      method: 'PATCH',
      headers: jsonHeaders(adminAToken),
      body: JSON.stringify({ difficulty: 'hard' }),
    });
    expect(patchDiffOnly.status).toBe(200);
    expect(
      ((await patchDiffOnly.json()) as { latest_version: { prompt_body: string } }).latest_version
        .prompt_body,
    ).toBe('Capital of France?');

    // Archive q2 via DELETE
    const delQ2 = await app.request(`/api/v1/orgs/${orgAId}/questions/${archivedQuestionId}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${adminAToken}` },
    });
    expect(delQ2.status).toBe(200);

    // List questions with filters
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/questions?status=active&search=Capital`, {
          headers: { authorization: `Bearer ${adminAToken}` },
        })
      ).status,
    ).toBe(200);

    // Bulk create
    const bulkRes = await app.request(`/api/v1/orgs/${orgAId}/questions/bulk`, {
      method: 'POST',
      headers: jsonHeaders(adminAToken),
      body: JSON.stringify({
        questions: [
          {
            question_type: 'true_false',
            title_summary: 'Bulk TF',
            prompt_body: 'Sky is blue?',
            answer_key: { expected_boolean: true },
          },
        ],
      }),
    });
    expect(bulkRes.status).toBe(201);

    // Import JSON (array + object + malformed), CSV (valid + invalid), QTI XML (valid + XXE + invalid)
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/questions/import`, {
          method: 'POST',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({ format: 'json', content: '{bad' }),
        })
      ).status,
    ).toBe(422);
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/questions/import`, {
          method: 'POST',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({
            format: 'json',
            content: JSON.stringify([
              { question_type: 'true_false', title_summary: 'Imp J1', prompt_body: '1=1?' },
            ]),
          }),
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/questions/import`, {
          method: 'POST',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({
            format: 'json',
            content: JSON.stringify({
              questions: [
                { question_type: 'true_false', title_summary: 'Imp J2', prompt_body: '2=2?' },
              ],
            }),
          }),
        })
      ).status,
    ).toBe(201);

    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/questions/import`, {
          method: 'POST',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({ format: 'csv', content: 'question_type,title_summary,prompt_body\n' }),
        })
      ).status,
    ).toBe(422);

    const csvPayload = [
      'question_type,difficulty,title_summary,prompt_body,options,correct_options,tag_slugs',
      'mcq_single,easy,"Quoted ""CSV"" Title","Prompt with, comma","a:One|b:Two",a,math|intro',
      'short_answer,,"Simple Title",Simple Prompt,,,',
      'mcq_single,,NoSepOption,"Pick X",optonly,,',
    ].join('\n');
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/questions/import`, {
          method: 'POST',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({ format: 'csv', content: csvPayload }),
        })
      ).status,
    ).toBe(201);

    // CSV import omitting optional columns (options, correct_options, tag_slugs, difficulty)
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/questions/import`, {
          method: 'POST',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({
            format: 'csv',
            content: 'question_type,title_summary,prompt_body\nshort_answer,Minimal CSV,Explain DFS',
          }),
        })
      ).status,
    ).toBe(201);

    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/questions/import`, {
          method: 'POST',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({
            format: 'qti_xml',
            content: '<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><item/>',
          }),
        })
      ).status,
    ).toBe(422);

    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/questions/import`, {
          method: 'POST',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({ format: 'qti_xml', content: '<questestinterop></questestinterop>' }),
        })
      ).status,
    ).toBe(422);

    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/questions/import`, {
          method: 'POST',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({
            format: 'qti_xml',
            content: '<questestinterop><item title="EmptyPrompt"><response_lid/></item></questestinterop>',
          }),
        })
      ).status,
    ).toBe(422);

    const qtiXml = `<?xml version="1.0"?>
      <questestinterop>
        <item title="QTI MCQ">
          <presentation>
            <material><mattext>Pick &lt;b&gt;A&lt;/b&gt;</mattext></material>
            <response_label ident="a"><material><mattext>Alpha</mattext></material></response_label>
            <response_label ident="b"><material><mattext>Beta</mattext></material></response_label>
          </presentation>
          <resprocessing><varequal>a</varequal></resprocessing>
        </item>
        <assessmentItem>
          <prompt>Short &amp; sweet</prompt>
        </assessmentItem>
      </questestinterop>`;
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/questions/import`, {
          method: 'POST',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({ format: 'qti_xml', content: qtiXml }),
        })
      ).status,
    ).toBe(201);

    // Export (viewer denied include_answer_keys: true -> 403; viewer allowed false; admin allowed true across json/csv/qti_xml)
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/questions/export`, {
          method: 'POST',
          headers: jsonHeaders(readerToken),
          body: JSON.stringify({ format: 'json', include_answer_keys: true }),
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/questions/export`, {
          method: 'POST',
          headers: jsonHeaders(readerToken),
          body: JSON.stringify({ format: 'json', include_answer_keys: false }),
        })
      ).status,
    ).toBe(200);

    const csvExp = await app.request(`/api/v1/orgs/${orgAId}/questions/export`, {
      method: 'POST',
      headers: jsonHeaders(adminAToken),
      body: JSON.stringify({ format: 'csv', include_answer_keys: true }),
    });
    expect(csvExp.status).toBe(200);
    expect(((await csvExp.json()) as { content: string }).content).toContain("'=Capital of France");

    const qtiExp = await app.request(`/api/v1/orgs/${orgAId}/questions/export`, {
      method: 'POST',
      headers: jsonHeaders(adminAToken),
      body: JSON.stringify({ format: 'qti_xml', include_answer_keys: true }),
    });
    expect(qtiExp.status).toBe(200);
  });

  it('covers assessment CRUD, sections, item pinning, lifecycle transitions, version locking & assignments', async () => {
    // Invalid schedule window -> 422
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/assessments`, {
          method: 'POST',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({
            title: 'Bad Window',
            duration_seconds: 1800,
            scheduled_start_at_ms: BASE_TS + 2000,
            scheduled_end_at_ms: BASE_TS + 1000,
          }),
        })
      ).status,
    ).toBe(422);

    // Create draft assessment
    const createRes = await app.request(`/api/v1/orgs/${orgAId}/assessments`, {
      method: 'POST',
      headers: jsonHeaders(adminAToken),
      body: JSON.stringify({
        title: 'Final Exam',
        duration_seconds: 3600,
        passing_score_percent: 60,
      }),
    });
    expect(createRes.status).toBe(201);
    assessmentId = ((await createRes.json()) as { id: string }).id;

    // Missing assessment -> 404 on GET/PATCH/sections/items/publish/assignments
    const missingId = generateUuidV7(BASE_TS);
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/assessments/${missingId}`, {
          headers: { authorization: `Bearer ${adminAToken}` },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/assessments/${missingId}`, {
          method: 'PATCH',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({ title: 'No' }),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/assessments/${missingId}/sections`, {
          method: 'POST',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({ title: 'S', sort_order: 0 }),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/assessments/${missingId}/sections/${missingId}/items`, {
          method: 'PUT',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({ items: [{ question_id: question1Id, sort_order: 0, marks_override: 5 }] }),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/assessments/${missingId}/publish`, {
          method: 'POST',
          headers: jsonHeaders(adminAToken),
          body: '{}',
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/assessments/${missingId}/assignments`, {
          headers: { authorization: `Bearer ${adminAToken}` },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/assessments/${missingId}/assignments`, {
          method: 'POST',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({ candidate_user_ids: [candidateUserId] }),
        })
      ).status,
    ).toBe(404);

    // GET assessment & PATCH assessment partial + full
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/assessments/${assessmentId}`, {
          headers: { authorization: `Bearer ${adminAToken}` },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/assessments/${assessmentId}`, {
          method: 'PATCH',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({ title: 'Final Exam Updated' }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/assessments/${assessmentId}`, {
          method: 'PATCH',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({
            description: 'Full description',
            scheduled_start_at_ms: BASE_TS + 10_000,
            scheduled_end_at_ms: BASE_TS + 100_000,
            duration_seconds: 3600,
            grace_period_seconds: 60,
            max_attempts: 2,
            passing_score_percent: 65,
            navigation_mode: 'sequential',
            shuffle_questions: true,
            shuffle_options: true,
            seb_required: false,
            seb_validation_mode: 'dynamic_ck',
            seb_config_template: null,
            proctoring_policy: {
              enabled: false,
              webcam_snapshots_enabled: false,
              snapshot_interval_sec: 60,
              require_proctoring_clearance: false,
              rules: [],
            },
            result_release_mode: 'manual_release',
            blind_grading: true,
            require_proctoring_clearance: false,
            lifecycle_state: 'draft',
          }),
        })
      ).status,
    ).toBe(200);

    // Create section
    const secRes = await app.request(`/api/v1/orgs/${orgAId}/assessments/${assessmentId}/sections`, {
      method: 'POST',
      headers: jsonHeaders(adminAToken),
      body: JSON.stringify({ title: 'Section 1', sort_order: 0 }),
    });
    expect(secRes.status).toBe(201);
    sectionId = ((await secRes.json()) as { id: string }).id;

    // Put items errors: missing section (404), missing question (404), archived question (422)
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/assessments/${assessmentId}/sections/${missingId}/items`, {
          method: 'PUT',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({ items: [{ question_id: question1Id, sort_order: 0, marks_override: 5 }] }),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/assessments/${assessmentId}/sections/${sectionId}/items`, {
          method: 'PUT',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({ items: [{ question_id: missingId, sort_order: 0, marks_override: 5 }] }),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/assessments/${assessmentId}/sections/${sectionId}/items`, {
          method: 'PUT',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({
            items: [{ question_id: archivedQuestionId, sort_order: 0, marks_override: 5 }],
          }),
        })
      ).status,
    ).toBe(422);

    // Valid PUT items
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/assessments/${assessmentId}/sections/${sectionId}/items`, {
          method: 'PUT',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({
            items: [{ question_id: question1Id, sort_order: 0, marks_override: 10 }],
          }),
        })
      ).status,
    ).toBe(200);

    // Lifecycle transitions: publish -> schedule (invalid json 400, empty body 200, json override 200) -> activate -> close -> archive
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/assessments/${assessmentId}/publish`, {
          method: 'POST',
          headers: jsonHeaders(adminAToken),
          body: '{}',
        })
      ).status,
    ).toBe(200);

    // Pinned question version is now locked!
    const q1AfterPublish = (await (
      await app.request(`/api/v1/orgs/${orgAId}/questions/${question1Id}`, {
        headers: { authorization: `Bearer ${adminAToken}` },
      })
    ).json()) as { latest_version: { is_locked: boolean } };
    expect(q1AfterPublish.latest_version.is_locked).toBe(true);

    // Cannot add section or replace items after publish (409 ASSESSMENT_LOCKED)
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/assessments/${assessmentId}/sections`, {
          method: 'POST',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({ title: 'Late Sec', sort_order: 1 }),
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/assessments/${assessmentId}/sections/${sectionId}/items`, {
          method: 'PUT',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({ items: [{ question_id: question1Id, sort_order: 0, marks_override: 5 }] }),
        })
      ).status,
    ).toBe(409);

    // Schedule invalid JSON -> 400
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/assessments/${assessmentId}/schedule`, {
          method: 'POST',
          headers: jsonHeaders(adminAToken),
          body: '{bad',
        })
      ).status,
    ).toBe(400);

    // Schedule with empty body
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/assessments/${assessmentId}/schedule`, {
          method: 'POST',
          headers: { authorization: `Bearer ${adminAToken}` },
        })
      ).status,
    ).toBe(200);

    // Second assessment to test schedule with JSON override + PATCH lifecycle_state
    const assess2 = (await (
      await app.request(`/api/v1/orgs/${orgAId}/assessments`, {
        method: 'POST',
        headers: jsonHeaders(adminAToken),
        body: JSON.stringify({ title: 'Exam 2', duration_seconds: 1800 }),
      })
    ).json()) as { id: string };
    const sec2 = (await (
      await app.request(`/api/v1/orgs/${orgAId}/assessments/${assess2.id}/sections`, {
        method: 'POST',
        headers: jsonHeaders(adminAToken),
        body: JSON.stringify({ title: 'S1', sort_order: 0 }),
      })
    ).json()) as { id: string };
    await app.request(`/api/v1/orgs/${orgAId}/assessments/${assess2.id}/sections/${sec2.id}/items`, {
      method: 'PUT',
      headers: jsonHeaders(adminAToken),
      body: JSON.stringify({ items: [{ question_id: question1Id, sort_order: 0, marks_override: 5 }] }),
    });
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/assessments/${assess2.id}`, {
          method: 'PATCH',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({ lifecycle_state: 'published' }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/assessments/${assess2.id}/schedule`, {
          method: 'POST',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({
            scheduled_start_at_ms: BASE_TS + 10_000,
            scheduled_end_at_ms: BASE_TS + 90_000,
          }),
        })
      ).status,
    ).toBe(200);

    // activate -> close -> archive on assessmentId
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/assessments/${assessmentId}/activate`, {
          method: 'POST',
          headers: jsonHeaders(adminAToken),
          body: '{}',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/assessments/${assessmentId}/close`, {
          method: 'POST',
          headers: jsonHeaders(adminAToken),
          body: '{}',
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/assessments/${assessmentId}/archive`, {
          method: 'POST',
          headers: jsonHeaders(adminAToken),
          body: '{}',
        })
      ).status,
    ).toBe(200);

    // Assignments: non-member -> 422, valid -> 201, re-upsert -> 201, GET -> 200, candidate denied -> 403
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/assessments/${assessmentId}/assignments`, {
          method: 'POST',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({ candidate_user_ids: [generateUuidV7(BASE_TS)] }),
        })
      ).status,
    ).toBe(422);

    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/assessments/${assessmentId}/assignments`, {
          method: 'POST',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({
            candidate_user_ids: [candidateUserId],
            extra_time_seconds: 300,
            extra_time_percent: 25,
            max_attempts_override: 2,
          }),
        })
      ).status,
    ).toBe(201);

    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/assessments/${assessmentId}/assignments`, {
          method: 'POST',
          headers: jsonHeaders(adminAToken),
          body: JSON.stringify({
            candidate_user_ids: [candidateUserId],
            extra_time_seconds: 600,
          }),
        })
      ).status,
    ).toBe(201);

    const listAssign = await app.request(
      `/api/v1/orgs/${orgAId}/assessments/${assessmentId}/assignments`,
      { headers: { authorization: `Bearer ${adminAToken}` } },
    );
    expect(listAssign.status).toBe(200);
    expect(((await listAssign.json()) as { items: unknown[] }).items).toHaveLength(1);

    // Candidate cannot mutate assessments -> 403
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/assessments`, {
          method: 'POST',
          headers: jsonHeaders(candidateToken),
          body: JSON.stringify({ title: 'No', duration_seconds: 600 }),
        })
      ).status,
    ).toBe(403);

    // Cross-tenant IDOR on Org A assessment by Org B admin -> 403
    expect(
      (
        await app.request(`/api/v1/orgs/${orgAId}/assessments/${assessmentId}`, {
          headers: { authorization: `Bearer ${adminBToken}` },
        })
      ).status,
    ).toBe(403);
  });
});
