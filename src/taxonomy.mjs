// Compatibility surface over the domain registry. The curated core that used to
// live here is `src/domain/registry.mjs`; this module keeps the historical
// import paths until every view imports the domain directly.
import { CORE_EXCLUSIONS, CORE_SCOPE, CORE_VERSION, coreRegistry } from './domain/registry.mjs';

export const TAXONOMY_VERSION = CORE_VERSION;
export const TAXONOMY_SCOPE = CORE_SCOPE;
export const TAXONOMY_EXCLUSIONS = CORE_EXCLUSIONS;
export const variants = coreRegistry.types;
export const airlines = coreRegistry.airlines;
export const types = coreRegistry.typeLabels;
export const carriers = coreRegistry.carrierLabels;
export const variant = coreRegistry.type;
export const airline = coreRegistry.airline;
