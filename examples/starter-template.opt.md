---
title: "API Gateway Rollout Template"
version: "0.1.0"
decisions:
  auth_mode:
    label: "Authentication Mode"
    category: "Security"
    status: open
    selected: mtls
    rationale: "Default to stateless OIDC JWTs while ingress exposure and quota tiers are finalized."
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
    selected: sliding_window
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
  exposure:
    label: "Ingress Exposure"
    category: "Networking"
    status: "open"
    selected: null
    rationale: ""
    options:
      internal_mesh:
        label: "Cluster-Internal Mesh"
        summary: "East-west gateway reachable only from workloads inside the private VPC."
        pros:
          - "No public internet attack surface or external WAF latency"
          - "Compatible with cluster-issued SPIFFE mTLS identities"
        cons:
          - "Cannot terminate browser or external partner traffic directly"
      partner_b2b:
        label: "Partner B2B Interconnect"
        summary: "Dedicated private link or IP-allowlisted ingress for contracted external tenants."
        pros:
          - "Isolates partner traffic from public DDoS spikes"
          - "Supports either mutual TLS tunnels or federated OIDC tokens"
        cons:
          - "Requires per-partner onboarding and network ACL coordination"
      public_edge:
        label: "Public Internet Edge"
        summary: "Internet-facing TLS ingress behind anycast CDN and edge WAF."
        pros:
          - "Direct reachability for browser, mobile, and public API consumers"
          - "Centralizes edge TLS termination and OWASP rule enforcement"
        cons:
          - "Requires strict stateless token validation and abuse throttling"
constraints:
  - "auth_mode == mtls => rate_limiter == token_bucket"
  - "exposure == public_edge => auth_mode == jwt_oidc"
---

# API Gateway Rollout Template

> Stored as `.opt.md` (the Markdown-compatible alias for `.mdo`) so standard Markdown viewers on GitHub, GitLab, and Obsidian render this document out of the box.

## 1. Edge Authentication

Incoming service calls authenticate via <Decision id="auth_mode" /> and propagate caller identity using <Choice id="auth_mode" field="header_contract" />.

<When expr="auth_mode == mtls">
- **Certificate Validation:** Enforce TLS 1.3 with peer certificate chain verification against the cluster SPIFFE trust bundle.
</When>

<When expr="auth_mode == jwt_oidc">
- **Token Validation:** Cache JWKS keys for 5 minutes and reject tokens with missing `aud` or expired `exp` claims.
</When>

## 2. Traffic Protection

Gateway replicas protect downstream upstreams with <Decision id="rate_limiter" />.

<When expr="rate_limiter == token_bucket">
- **Burst Profile:** Replenish 200 req/s per workload identity with a burst capacity of 500 requests.
</When>

<When expr="rate_limiter == sliding_window">
- **Quota Profile:** Evaluate a 60-second sliding log in Redis and return `429 Too Many Requests` with `Retry-After`.
</When>

## 3. Ingress Exposure & Defense Posture

Traffic enters the gateway through <Decision id="exposure" />, which combines with authentication and rate limiting to select the active defense posture:

<When expr="exposure == public_edge || (exposure == partner_b2b && rate_limiter == sliding_window)">
- **Zero-Trust Edge Hardening:** Enforce OWASP WAF inspection, JWT `jti` replay deduplication, and strict per-tenant `X-RateLimit-Remaining` headers across regions.

<When expr="rate_limiter == sliding_window">
- **Distributed Edge Throttling:** Propagate abuse-score bans across PoPs via Redis pub/sub within `500 ms`.
</When>

<When expr="rate_limiter == token_bucket">
- **Edge Burst Shield:** Enforce per-PoP token buckets in front of upstream origin pools.
</When>
</When>

<When expr="(exposure == partner_b2b && rate_limiter == token_bucket) || (exposure == internal_mesh && rate_limiter == sliding_window)">
- **Hybrid Boundary Controls:** Apply per-route outlier ejection (`5xx` circuit breaking) and tenant quota telemetry without full internet WAF payload inspection.
</When>

<When expr="exposure != public_edge && exposure != partner_b2b && (auth_mode == mtls || rate_limiter == token_bucket)">
- **East-West Fast Path:** Bypass external WAF and cross-replica quota round-trips to keep p99 gateway proxy overhead under `0.4 ms` in-memory.
</When>
