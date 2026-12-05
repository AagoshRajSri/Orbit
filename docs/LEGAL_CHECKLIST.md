# [DRAFT] Orbit Legal-Risk Minimization Checklist

> **Status:** **DRAFT**  
> **Disclaimer:** This document is an engineering risk-hygiene checklist, **not legal advice**. All items in Section 5 must be reviewed by qualified legal counsel before any public launch.

---

## 1. Audience & Copy Hygiene (v1)

- [ ] **18+ Adult Gate:** Implement explicit 18+ age confirmation during onboarding and state 18+ eligibility in Terms of Service.
- [ ] **No Youth Copy:** Audit all docs, UI strings, and store metadata to ensure no youth-targeted positioning.
- [ ] **Terminology Discipline:** Zero occurrences of `"dark web"`, `"anonymous"`, `"untraceable"`, `"safest"`, `"unhackable"`, or `"military-grade"` anywhere in code, UI, docs, or store listings (visual style is `"dark mode"`).
- [ ] **Pre-Audit & Honest Disclosures:** `README.md` and onboarding clearly state pre-audit beta status, known limitations, metadata visible to the relay, and web convenience tier vs native strong tier differences.

---

## 2. Privacy Law Hygiene (India DPDP Act & GDPR Alignment)

- [ ] **Data Minimization:** Collect/store zero email addresses, phone numbers, names, IP logs, device IDs, or third-party analytics/crash SDKs.
- [ ] **Purpose Limitation & Explicit Retention (`docs/PRIVACY_POLICY.md`):**
  - Document exact processing scope: public identity/prekeys, domain-separated hash of `receive_secret`, transient encrypted relay envelopes (short TTL, RAM-only), encrypted media blobs (`24–72h` TTL), hashed abuse block-list.
  - Document explicit TTLs and zero-IP/zero-content log retention.
- [ ] **Deletion on Request:** Implement an authenticated inbox deletion / key revocation endpoint (`DELETE` inbox + prekeys + hashed secret).
- [ ] **No Third-Party Trackers:** Zero analytics, telemetry, or crash-reporting SDKs without explicit owner approval.

---

## 3. Abuse Controls & Content Hosting Hygiene

- [ ] **Acceptable Use & Abuse Policy (`docs/ABUSE_POLICY.md`):** Prohibits illegal content, CSAM, non-consensual content, harassment, and spam; specifies inbox blocking and blob takedown mechanisms.
- [ ] **No Stranger Discovery:** No public user directory or search; contacts via explicit QR/handle exchange only.
- [ ] **Spam & Flood Prevention:** Per-inbox rate limits + Proof-of-Work (PoW) on contact initiation and media upload-init.
- [ ] **Voluntary User Report Flow:** Client-side **Report** action allows a recipient to voluntarily forward decrypted message(s) + context to a Trust & Safety inbox (relay cannot inspect messages unilaterally).
- [ ] **Operator Block-List & Audit Log:** Block offending `inbox_id`s by hash with an audit log storing **no message content and no IP addresses**.
- [ ] **Encrypted Blob Hosting Controls (Section 15.4):**
  - Ciphertext only; 128-bit random capability `blobId`; no directory listing/search; `Referrer-Policy: no-referrer`.
  - Hard file size caps, per-inbox storage quotas, upload rate limits, PoW on `upload-init`.
  - Mandatory lifecycle TTL expiry (`24–72h`) verified by automated tests.
  - Takedown endpoint/process by `blobId` for reported abuse (with content-free, IP-free audit entry).

---

## 4. Licensing, IP, Secrets & Supply Chain

- [ ] **Project License:** Apache License 2.0 ([LICENSE](../LICENSE) and [NOTICE](../NOTICE) added).
- [ ] **Clean-Room Rule:** Do not copy code from Signal, Shhh, Session, SimpleX, or other messaging apps; rely only on standard libraries and public specifications, credited in `NOTICE`.
- [ ] **Dependency License Audit:** Run automated license checker in CI (`npm audit` + license check). **Block GPL/AGPL dependencies** (including `libsignal` AGPL bindings) unless explicitly approved by owner.
- [ ] **Asset Provenance:** Remove all fonts, sounds, images, and ML models with unclear licenses; document every retained asset's permissive license in `NOTICE`.
- [ ] **Pre-Beta Name & Trademark Gate (`BLOCKING PRE-BETA`):** Keep `"Orbit"` strictly as an internal codename; **choose a final public project name and complete a trademark clearance search** across target jurisdictions and app stores before invite-only adult beta or any public release.
- [ ] **Secret Hygiene & Clean Git History Before Open-Sourcing:**
  - Rotate/invalidate all previously committed fallback/admin credentials and exposed Atlas cluster topology references.
  - Publish a clean-history repository (fresh orphan/squashed history or verified `git filter-repo` rewrite) and verify with `gitleaks` before making the repo public.

---

## 5. Items Requiring Qualified Legal Counsel (Do NOT Decide Without a Lawyer)

1. **Entity & Liability Structure:** Appropriate legal entity and liability protection for a solo/student founder operating an encrypted relay and blob store.
2. **Illegal-Content & Child-Safety Obligations:** Statutory notice, reporting, and takedown obligations across India, US, EU, and UK — specifically regarding **hosted encrypted expiring blobs** (S3-compatible store) where the operator cannot decrypt contents.
3. **Lawful-Request Handling Policy:** Formal procedure for responding to subpoenas/court orders/law-enforcement requests given minimal metadata and RAM-only design.
4. **Encryption Export / Distribution Compliance:** Export-control classification and filing requirements (if any) for distributing cryptographic software across jurisdictions.
5. **App Store & Age-Rating Policies:** Apple App Store and Google Play compliance for E2EE messengers, 18+ age gating, and user-generated report flows.
6. **Final Legal Review of Policies:** Lawyer sign-off on Terms of Service, Privacy Policy (`docs/PRIVACY_POLICY.md`), Acceptable Use Policy (`docs/ABUSE_POLICY.md`), and `SECURITY.md`.
7. **Hosting Provider Terms of Service:** Verify cloud/VPS/S3/CDN providers do not restrict encrypted relays, pseudonymous keypair-handle messaging, or capability-URL blob storage.
8. **Tor / Onion Mode Decision:** Legal risk assessment of whether to ever enable or ship the behind-flag Tor/onion transport in future releases.

---

## 6. Release Gating Sequence

1. **Private Development Repo** — Strip, migrate to TypeScript strict, implement blind relay + audited crypto + benchmarks.
2. **Clean History + `SECURITY.md`** — Clean git history, `gitleaks` zero findings, coordinated vulnerability disclosure policy published.
3. **Pre-Beta Name + Trademark Gate + Open-Source Repo (Honest README)** — Final public name chosen & trademark search completed; clean source published with explicit pre-audit warning.
4. **Invite-Only Adult Beta (18+)** — Limited adult testing cohort.
5. **External Security Audit + Legal Counsel Sign-Off** *(MANDATORY GATE)* — Resolve audit findings and complete Section 5 legal review.
6. **Public Launch.**
