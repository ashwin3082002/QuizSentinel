import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { describe, expect, it } from 'vitest';
import type { ProctoringAction } from '@quizsentinel/contracts';
import {
  DomainError,
  GENESIS_HASH_HEX,
  canonicalizeSebJson,
  computeHashChainEntry,
  computeSebConfigKey,
  computeSebRequestHash,
  constantTimeEqual,
  evaluateProctoringPolicy,
  evaluateSebOsPolicy,
  generateSebPlistXml,
  serializePlistValue,
  stripUrlFragment,
  verifyHashChain,
  verifySebRequest,
} from '@quizsentinel/domain';

describe('SEB OS policy, JSON canonicalization, plist serialization, and request verification', () => {
  it('evaluates OS policy for supported and unsupported platforms', () => {
    expect(evaluateSebOsPolicy('macos', 'BLOCK_STRICT')).toEqual({
      allowed: true,
      status: 'supported',
    });
    expect(evaluateSebOsPolicy('windows', 'LAB_DEVICE_REQUIRED')).toEqual({
      allowed: true,
      status: 'supported',
    });
    expect(evaluateSebOsPolicy('linux', 'FALLBACK_BROWSER_PROCTORED')).toEqual({
      allowed: true,
      status: 'bypassed_policy_override',
      auditEvent: 'SEB_BYPASSED_POLICY_OVERRIDE',
    });
    expect(evaluateSebOsPolicy('chromeos', 'LAB_DEVICE_REQUIRED')).toEqual({
      allowed: false,
      status: 'blocked',
      reason: 'LAB_DEVICE_REQUIRED',
    });
    expect(evaluateSebOsPolicy('android', 'BLOCK_STRICT')).toEqual({
      allowed: false,
      status: 'blocked',
      reason: 'UNSUPPORTED_OS_FOR_SEB',
    });
  });

  it('canonicalizes SEB JSON and computes deterministic Config Key hash', () => {
    const objA = {
      originatorVersion: '3.7.0',
      b: 1,
      a: 'hello/world',
      A: 'upper',
      emptyDict: {},
      omitted: undefined,
      nested: { z: true, emptyInner: {}, list: [{ k: 1 }, 2] },
    };
    const objB = {
      nested: { list: [{ k: 1 }, 2], z: true },
      A: 'upper',
      a: 'hello/world',
      b: 1,
    };

    const jsonA = canonicalizeSebJson(objA);
    const jsonB = canonicalizeSebJson(objB);
    expect(jsonA).toBe(jsonB);
    expect(jsonA).not.toContain('originatorVersion');
    expect(jsonA).not.toContain('emptyDict');
    expect(jsonA).toContain('hello/world');
    expect(computeSebConfigKey(objA)).toBe(computeSebConfigKey(objB));
  });

  it('serializes plist primitives, empty/non-empty collections, and generates full SEB plist XML', () => {
    expect(serializePlistValue(true, '')).toBe('<true/>');
    expect(serializePlistValue(false, '')).toBe('<false/>');
    expect(serializePlistValue(42.9, '')).toBe('<integer>42</integer>');
    expect(serializePlistValue('<a&b"\'>', '')).toBe('<string>&lt;a&amp;b&quot;&apos;&gt;</string>');
    expect(serializePlistValue([], '')).toBe('<array/>');
    expect(serializePlistValue({}, '')).toBe('<dict/>');

    const minimal = generateSebPlistXml({
      startUrl: 'https://exam.example.edu/launch?t=1',
      template: {
        allow_quit: false,
        allow_video_capture: false,
        allow_audio_capture: false,
        allowed_displays_max_number: 1,
        allow_display_builtin: true,
        enable_url_filter: true,
        url_filter_rules: [],
        unsupported_os_policy: 'BLOCK_STRICT',
        allowed_bek_hashes: [],
      },
    });
    expect(minimal.xml).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(minimal.configKeyHash).toMatch(/^[0-9a-f]{64}$/);

    const full = generateSebPlistXml({
      startUrl: 'https://exam.example.edu/launch',
      template: {
        allow_quit: true,
        quit_url: 'https://exam.example.edu/quit',
        hashed_quit_password: 'a'.repeat(64),
        allow_video_capture: true,
        allow_audio_capture: true,
        allowed_displays_max_number: 2,
        allow_display_builtin: false,
        enable_url_filter: true,
        url_filter_rules: ['https://exam.example.edu/*'],
        unsupported_os_policy: 'BLOCK_STRICT',
        allowed_bek_hashes: [],
      },
    });
    expect(full.xml).toContain('<key>quitURL</key>');
    expect(full.xml).toContain('<key>hashedQuitPassword</key>');
    expect(full.xml).toContain('<key>URLFilterRules</key>');
  });

  it('strips URL fragments, checks constantTimeEqual, and verifies dynamic_ck and static_ck_bek SEB requests', () => {
    expect(stripUrlFragment('https://exam.edu/take#sec1')).toBe('https://exam.edu/take');
    expect(stripUrlFragment('https://exam.edu/take')).toBe('https://exam.edu/take');

    expect(constantTimeEqual('abc', 'abc')).toBe(true);
    expect(constantTimeEqual('abc', 'abd')).toBe(false);
    expect(constantTimeEqual('abc', 'abcd')).toBe(false);

    const pageUrl = 'https://exam.edu/session/123#q1';
    const apiUrl = 'https://api.exam.edu/api/v1/seb/verify';
    const ck = 'a'.repeat(64);
    const bek = 'b'.repeat(64);
    const ckJsReqHash = computeSebRequestHash(pageUrl, ck);
    const ckHdrReqHash = computeSebRequestHash(apiUrl, ck);
    const bekJsReqHash = computeSebRequestHash(pageUrl, bek);
    const bekHdrReqHash = computeSebRequestHash(apiUrl, bek);

    expect(
      verifySebRequest({
        request: {
          ticket: 'wrong-ticket-123456',
          nonce: 'nonce-1234567890',
          page_url: pageUrl,
        },
        expectedConfigKeyHash: ck,
        expectedTicket: 'ticket-1234567890',
        expectedNonce: 'nonce-1234567890',
        validationMode: 'dynamic_ck',
      }),
    ).toEqual({ verified: false, reason: 'INVALID_LAUNCH_TICKET' });

    expect(
      verifySebRequest({
        request: {
          ticket: 'ticket-1234567890',
          nonce: 'wrong-nonce-123456',
          page_url: pageUrl,
        },
        expectedConfigKeyHash: ck,
        expectedTicket: 'ticket-1234567890',
        expectedNonce: 'nonce-1234567890',
        validationMode: 'dynamic_ck',
      }),
    ).toEqual({ verified: false, reason: 'INVALID_CHALLENGE_NONCE' });

    expect(
      verifySebRequest({
        request: {
          ticket: 'ticket-1234567890',
          nonce: 'nonce-1234567890',
          page_url: pageUrl,
        },
        expectedConfigKeyHash: ck,
        expectedTicket: 'ticket-1234567890',
        expectedNonce: 'nonce-1234567890',
        validationMode: 'dynamic_ck',
      }),
    ).toEqual({ verified: false, reason: 'MISSING_SEB_CONFIG_KEY_HASH' });

    expect(
      verifySebRequest({
        request: {
          ticket: 'ticket-1234567890',
          nonce: 'nonce-1234567890',
          page_url: pageUrl,
          js_config_key_hash: 'f'.repeat(64),
        },
        expectedConfigKeyHash: ck,
        expectedTicket: 'ticket-1234567890',
        expectedNonce: 'nonce-1234567890',
        validationMode: 'dynamic_ck',
      }),
    ).toEqual({ verified: false, reason: 'JS_CONFIG_KEY_MISMATCH' });

    expect(
      verifySebRequest({
        request: {
          ticket: 'ticket-1234567890',
          nonce: 'nonce-1234567890',
          page_url: pageUrl,
        },
        expectedConfigKeyHash: ck,
        expectedTicket: 'ticket-1234567890',
        expectedNonce: 'nonce-1234567890',
        headerConfigKeyHash: ckHdrReqHash,
        validationMode: 'dynamic_ck',
      }),
    ).toEqual({ verified: false, reason: 'MISSING_HEADER_REQUEST_URL' });

    expect(
      verifySebRequest({
        request: {
          ticket: 'ticket-1234567890',
          nonce: 'nonce-1234567890',
          page_url: pageUrl,
        },
        expectedConfigKeyHash: ck,
        expectedTicket: 'ticket-1234567890',
        expectedNonce: 'nonce-1234567890',
        headerConfigKeyHash: 'f'.repeat(64),
        headerRequestUrl: apiUrl,
        validationMode: 'dynamic_ck',
      }),
    ).toEqual({ verified: false, reason: 'HEADER_CONFIG_KEY_MISMATCH' });

    expect(
      verifySebRequest({
        request: {
          ticket: 'ticket-1234567890',
          nonce: 'nonce-1234567890',
          page_url: pageUrl,
          js_config_key_hash: ckJsReqHash.toUpperCase(),
        },
        expectedConfigKeyHash: ck,
        expectedTicket: 'ticket-1234567890',
        expectedNonce: 'nonce-1234567890',
        headerConfigKeyHash: ckHdrReqHash,
        headerRequestUrl: apiUrl,
        validationMode: 'dynamic_ck',
      }),
    ).toEqual({ verified: true });

    // static_ck_bek cases
    expect(
      verifySebRequest({
        request: {
          ticket: 'ticket-1234567890',
          nonce: 'nonce-1234567890',
          page_url: pageUrl,
          js_config_key_hash: ckJsReqHash,
        },
        expectedConfigKeyHash: ck,
        expectedTicket: 'ticket-1234567890',
        expectedNonce: 'nonce-1234567890',
        validationMode: 'static_ck_bek',
      }),
    ).toEqual({ verified: false, reason: 'MISSING_BEK_OR_ALLOWLIST' });

    expect(
      verifySebRequest({
        request: {
          ticket: 'ticket-1234567890',
          nonce: 'nonce-1234567890',
          page_url: pageUrl,
          js_config_key_hash: ckJsReqHash,
          js_browser_exam_key_hash: 'e'.repeat(64),
        },
        expectedConfigKeyHash: ck,
        expectedTicket: 'ticket-1234567890',
        expectedNonce: 'nonce-1234567890',
        allowedBekHashes: [bek],
        validationMode: 'static_ck_bek',
      }),
    ).toEqual({ verified: false, reason: 'BEK_ALLOWLIST_MISMATCH' });

    expect(
      verifySebRequest({
        request: {
          ticket: 'ticket-1234567890',
          nonce: 'nonce-1234567890',
          page_url: pageUrl,
          js_config_key_hash: ckJsReqHash,
          js_browser_exam_key_hash: bekJsReqHash,
        },
        expectedConfigKeyHash: ck,
        expectedTicket: 'ticket-1234567890',
        expectedNonce: 'nonce-1234567890',
        headerBekHash: bekHdrReqHash,
        allowedBekHashes: [bek],
        validationMode: 'static_ck_bek',
      }),
    ).toEqual({ verified: false, reason: 'MISSING_HEADER_REQUEST_URL' });

    expect(
      verifySebRequest({
        request: {
          ticket: 'ticket-1234567890',
          nonce: 'nonce-1234567890',
          page_url: pageUrl,
          js_config_key_hash: ckJsReqHash,
          js_browser_exam_key_hash: bekJsReqHash,
        },
        expectedConfigKeyHash: ck,
        expectedTicket: 'ticket-1234567890',
        expectedNonce: 'nonce-1234567890',
        headerBekHash: 'd'.repeat(64),
        headerRequestUrl: apiUrl,
        allowedBekHashes: [bek],
        validationMode: 'static_ck_bek',
      }),
    ).toEqual({ verified: false, reason: 'BEK_ALLOWLIST_MISMATCH' });

    expect(
      verifySebRequest({
        request: {
          ticket: 'ticket-1234567890',
          nonce: 'nonce-1234567890',
          page_url: pageUrl,
          js_config_key_hash: ckJsReqHash,
          js_browser_exam_key_hash: bekJsReqHash,
        },
        expectedConfigKeyHash: ck,
        expectedTicket: 'ticket-1234567890',
        expectedNonce: 'nonce-1234567890',
        headerConfigKeyHash: ckHdrReqHash,
        headerBekHash: bekHdrReqHash,
        headerRequestUrl: apiUrl,
        allowedBekHashes: [bek],
        validationMode: 'static_ck_bek',
      }),
    ).toEqual({ verified: true });
  });
});

describe('Proctoring policy evaluation and tamper-evident hash chain', () => {
  it('evaluates advisory proctoring rules and bars AUTO_FAIL / AUTO_ZERO_SCORE (VETO-05)', () => {
    expect(() =>
      evaluateProctoringPolicy(
        [
          {
            event_type: 'TAB_BLUR',
            threshold_count: 1,
            time_window_sec: 60,
            severity: 'high',
            action: 'AUTO_FAIL' as unknown as ProctoringAction,
          },
        ],
        [{ eventType: 'TAB_BLUR', occurredAtMs: 1000 }],
      ),
    ).toThrow(DomainError);

    const triggered = evaluateProctoringPolicy(
      [
        {
          event_type: 'NO_EVENTS',
          threshold_count: 1,
          time_window_sec: 60,
          severity: 'info',
          action: 'LOG_ONLY',
        },
        {
          event_type: 'COPY_ATTEMPT',
          threshold_count: 3,
          time_window_sec: 30,
          severity: 'medium',
          action: 'CANDIDATE_WARNING',
        },
        {
          event_type: 'TAB_BLUR',
          threshold_count: 2,
          time_window_sec: 60,
          severity: 'high',
          action: 'FLAG_FOR_REVIEW',
        },
      ],
      [
        { eventType: 'COPY_ATTEMPT', occurredAtMs: 10_000 },
        { eventType: 'COPY_ATTEMPT', occurredAtMs: 50_000 },
        { eventType: 'TAB_BLUR', occurredAtMs: 120_000 },
        { eventType: 'TAB_BLUR', occurredAtMs: 100_000 },
      ],
    );
    expect(triggered).toEqual([
      {
        eventType: 'TAB_BLUR',
        action: 'FLAG_FOR_REVIEW',
        severity: 'high',
        countInWindow: 2,
      },
    ]);
  });

  it('computes and verifies tamper-evident hash chains', () => {
    expect(verifyHashChain([])).toBe(true);

    const e1Base = {
      prevHash: GENESIS_HASH_HEX,
      seq: 1,
      eventType: 'SESSION_STARTED',
      occurredAtUtc: '2026-11-28T00:00:00.000Z',
      payload: { assessmentId: 'a1' },
    };
    const e1Hash = computeHashChainEntry(e1Base);

    const e2Base = {
      prevHash: e1Hash,
      seq: 2,
      eventType: 'TAB_BLUR',
      occurredAtUtc: '2026-11-28T00:01:00.000Z',
      payload: { durationMs: 250 },
      evidenceSha256: bytesToHex(sha256(utf8ToBytes('snapshot-bytes'))),
    };
    const e2Hash = computeHashChainEntry(e2Base);

    const chain = [
      { ...e1Base, entryHash: e1Hash },
      { ...e2Base, entryHash: e2Hash },
    ];
    expect(verifyHashChain(chain)).toBe(true);

    // Broken prevHash
    expect(
      verifyHashChain([
        { ...e1Base, entryHash: e1Hash },
        { ...e2Base, prevHash: 'f'.repeat(64), entryHash: e2Hash },
      ]),
    ).toBe(false);

    // Tampered payload / entryHash mismatch
    expect(
      verifyHashChain([
        { ...e1Base, entryHash: e1Hash },
        { ...e2Base, entryHash: 'e'.repeat(64) },
      ]),
    ).toBe(false);
  });
});
