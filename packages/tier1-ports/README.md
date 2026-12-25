# @knowhow/tier1-ports

Types for the knowhow SSO plugin port (MIT). A plugin module exports `SsoPluginModule`
(`pluginApiVersion`, `manifest`, `migrations`, `createSsoPlugin`); the host injects `SsoPluginDeps`.
Zero dependencies. The one runtime export is `SSO_PLUGIN_API_VERSION`.
