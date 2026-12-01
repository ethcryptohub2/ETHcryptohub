# SMARTEXIT Square Social Automation Architecture

This module is additive. Existing scanners and execution behavior remain unchanged.

## Flow

`market_signals` and `signal_events` -> transactional database trigger -> `square_signal_events` -> `square_post_queue` -> independent worker -> content/template/chart -> Square media upload -> Square post API -> history/audit.

## Safety defaults

- Publishing mode: `DRY_RUN`
- Master Auto Trigger: off
- Public posting: off
- Activation timestamp: migration time
- 100 post/day default
- 400 upload/day default
- Unknown submissions are quarantined and never automatically retried
- Optional publishing windows use UTC; closed-window jobs are deferred without consuming quota.
- Event templates and strategy/event hashtag overrides are stored in the existing `square_settings.templates` JSONB field. Mandatory market-observation/safety copy and built-in tags remain appended.

## Official API pin

- Repository: `binance/binance-skills-hub`, skill version `2.0.0`
- Commit: `7d1b1f78d525f9e653b96819f91a549302fda1da`
- The pinned commit and current `main` both report skill version `2.0.0` and the same posting/media contract at review time.
- Short text posts use `/content/add` on the v1 base with `contentType=1` and `bodyTextOnly`.
- Short image posts upload through `/image/presignedUrl`, S3 PUT, and `/image/imageStatus`, then use `contentType=1`, `bodyTextOnly`, and `imageList`; the official CLI allows up to 4 images.
- The official implementation maps JPG/JPEG, PNG, GIF, and WebP to their respective MIME types.
- Documented daily limits: 100 posts and 400 media uploads.
- `/content/add` HTTP 504 is treated as a successful-but-unidentified submission by the official CLI; this worker quarantines it as `UNKNOWN_SUBMISSION_OUTCOME` and never automatically retries it.
- Error `20013` reports that content length is limited, but the reviewed official source does not publish a numeric text limit or image-size maximum. The application currently enforces local 10,000-character and 10-MB chart caps; these are application guards, not claimed platform limits.
- Account/device restrictions are reported by codes including `30008`, `2000001`, and `2000002`. Account eligibility cannot be verified without owner-side credentials and Creator Center access.
- No non-mutating API connectivity check is documented. A saved key is not proof of posting access; no controlled or public post was made.

## Secret handling

Set `SQUARE_CREDENTIAL_ENCRYPTION_KEY` to a 32-character or longer secret in the server environment.
Store the Binance key only in `square_credentials.encrypted_key`. API responses expose only masked key metadata.
