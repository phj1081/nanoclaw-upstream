/** Backward-compatible alias for the unified CLIProxyAPI provider. */
import { createCLIProxyContainerConfig } from './cliproxy.js';
import { registerProviderContainerConfig } from './provider-container-registry.js';

registerProviderContainerConfig('gpt-proxy', createCLIProxyContainerConfig);
