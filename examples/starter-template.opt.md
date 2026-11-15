---
title: "API Gateway Rollout Template"
version: "0.1.0"
decisions:
  auth_mode:
    label: "Authentication Mode"
    category: "Security"
    status: "locked"
    selected: "mtls"
    rationale: "Internal service mesh already issues short-lived SPIFFE X.509 client certificates."
    options:
      mtls:
        label: "Mutual TLS (SPIFFE)"
        summary: "Zero-token transport-level identity verified at the gateway TLS terminator."
        pros:
          - "Eliminates per-request JWKS verification overhead"
          - "Binds workload identity directly to transport certificates"
        cons:
          - "Requires automated certificate rotation infrastructure"
        tokens:
          header_contract: "X-Forwarded-Client-Cert"
      jwt_oidc:
        label: "OIDC Bearer JWT"
        summary: "Stateless signed JWTs validated against an upstream identity provider."
        pros:
          - "Works across external browser and mobile clients"
          - "Supports fine-grained OAuth2 scope claims"
        cons:
          - "Adds signature verification CPU cost and revocation lag"
        tokens:
          header_contract: "Authorization: Bearer <token>"
  rate_limiter:
    label: "Rate Limiting Strategy"
    category: "Traffic"
    status: "open"
    selected: "token_bucket"
    rationale: ""
    options:
      token_bucket:
        label: "Token Bucket (Local + Burst)"
        summary: "Allows short traffic bursts while enforcing a steady-state request rate."
        pros:
          - "Low memory footprint and sub-millisecond in-memory enforcement"
          - "Absorbs legitimate client retry spikes cleanly"
        cons:
          - "Per-node counters drift slightly under uneven load balancing"
      sliding_window:
        label: "Redis Sliding Window"
        summary: "Globally synchronized per-tenant rate counter backed by Redis."
        pros:
          - "Strict global quota accuracy across gateway replicas"
          - "Immediate quota visibility across regions"
        cons:
          - "Adds network round-trip latency and Redis availability dependency"
constraints:
  - "auth_mode == mtls => rate_limiter == token_bucket"
---

# API Gateway Rollout Template

> Stored as `.opt.md` (the Markdown-compatible alias for `.mdo`) so standard Markdown viewers on GitHub, GitLab, and Obsidian render this document out of the box.

## 1. Edge Authentication

Incoming service calls authenticate via <Decision id="auth_mode" /> and propagate caller identity using <Choice id="auth_mode" field="header_contract" />.

<When decision="auth_mode" is="mtls">
- **Certificate Validation:** Enforce TLS 1.3 with peer certificate chain verification against the cluster SPIFFE trust bundle.
</When>

<When decision="auth_mode" is="jwt_oidc">
- **Token Validation:** Cache JWKS keys for 5 minutes and reject tokens with missing `aud` or expired `exp` claims.
</When>

## 2. Traffic Protection

Gateway replicas protect downstream upstreams with <Decision id="rate_limiter" />.

<When decision="rate_limiter" is="token_bucket">
- **Burst Profile:** Replenish 200 req/s per workload identity with a burst capacity of 500 requests.
</When>

<When decision="rate_limiter" is="sliding_window">
- **Quota Profile:** Evaluate a 60-second sliding log in Redis and return `429 Too Many Requests` with `Retry-After`.
</When>
