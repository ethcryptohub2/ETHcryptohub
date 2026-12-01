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

## Official API pin

- Repository: `binance/binance-skills-hub`
- Commit: `7d1b1f78d525f9e653b96819f91a549302fda1da`
- Verified limits: 100 posts/day, 400 uploads/day, 504 on `/content/add` means submission outcome is unknown
- Text short posts use `contentType=1`
- Chart short posts use `contentType=1` with `imageList=[uploadedUrl]`

## Secret handling

Set `SQUARE_CREDENTIAL_ENCRYPTION_KEY` to a 32-character or longer secret in the server environment.
Store the Binance key only in `square_credentials.encrypted_key`. API responses expose only masked key metadata.
