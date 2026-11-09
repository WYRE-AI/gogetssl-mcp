// Never let a developer's real credentials or mode leak into the suite.
for (const key of ['GOGETSSL_USERNAME', 'GOGETSSL_API_PASSWORD', 'AUTH_MODE', 'GOGETSSL_TOOL_TIERS', 'CONDUIT_S2S_SECRET']) delete process.env[key];
