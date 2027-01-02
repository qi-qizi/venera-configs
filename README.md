# venera-configs

Configuration file repository for venera

## Create a new configuration

1. Download `_template_.js`, `_venera_.js`, put them in the same directory
2. Rename `_template_.js` to `your_config_name.js`
3. Edit `your_config_name.js` to your needs. 
   - The `_template_.js` file contains comments to help you with that. 
   - The `_venera_.js` is used for code completion in your IDE.

## Source health check

The `Source Health Check` GitHub Actions workflow runs daily at 08:17 Asia/Shanghai and can also be started manually. It checks the configured public source probes, publishes a summary in the Actions run, and records daily state on the `health-status` branch.

A source must fail two consecutive checks before it is treated as broken and reported through the `source-health` issue. Probe targets are configured in `scripts/healthcheck/probes.json`. At present Baozi is checked through search, details, chapter images and the first image download; CopyManga and CopyManga (multi-account) are checked at the search level because their detail endpoint is currently protected by the app's anonymous 210 check.
