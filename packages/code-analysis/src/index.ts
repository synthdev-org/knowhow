export type { CodeFileAnalysis, CodeUnit, SymbolKind, DeclaredSymbol, ImportReference } from "./domain/dtos.js";
export type {
  CodeParser,
  CrossFileResolver,
  UnresolvedImport,
  ResolvedImportEdge,
  CrossContainerCandidate,
  ManifestExtractionRunner,
} from "./domain/ports.js";
export {
  TreeSitterCodeParser,
  CODE_PARSER_GUARD_DEFAULTS,
  DEFAULT_TIMEOUT_MICROS,
  SUPPORTED_LANGUAGE_FAMILIES,
  type CodeParserSizeGuards,
  type CodeParseFailureReason,
  type CodeParseFailureContext,
  type TreeSitterCodeParserOptions,
  type SupportedFamily,
} from "./adapters/tree-sitter-code-parser.js";
export {
  TypeScriptCrossFileResolver,
  type TypeScriptCrossFileResolverOptions,
  type TypeScriptCrossContainerEvent,
} from "./adapters/typescript-cross-file-resolver.js";
export {
  PhpCrossFileResolver,
  type PhpCrossFileResolverOptions,
  type PhpCrossContainerEvent,
} from "./adapters/php-cross-file-resolver.js";
export {
  GoCrossFileResolver,
  type GoCrossFileResolverOptions,
  type GoCrossContainerEvent,
} from "./adapters/go-cross-file-resolver.js";
export {
  PythonCrossFileResolver,
  type PythonCrossFileResolverOptions,
  type PythonCrossContainerEvent,
} from "./adapters/python-cross-file-resolver.js";
export { JavaCrossFileResolver, type JavaCrossFileResolverOptions } from "./adapters/java-cross-file-resolver.js";
export { KotlinCrossFileResolver, type KotlinCrossFileResolverOptions } from "./adapters/kotlin-cross-file-resolver.js";
// code-review fix (2026-09-28): `DEFAULT_MAX_MANIFEST_BYTES` exported alongside its sibling
// `checkManifestSizeCap` — a cross-package consumer (packages/indexing's
// `TenantCandidateIndexBuilder`) only has this barrel to import through (architecture rule 14) and
// previously had no way to reuse the hoisted constant, forcing it back into the exact
// independently-redefined-in-lockstep duplication `manifest-size-guard.ts`'s own hoist was meant to
// eliminate.
export { checkManifestSizeCap, DEFAULT_MAX_MANIFEST_BYTES, manifestByteLength, type ManifestSizeCapResult } from "./adapters/manifest-size-guard.js";
export { extractSetupPyPackageName } from "./adapters/setup-py-manifest-parser.js";
export {
  resolveContainerNameCollision,
  type ContainerNameCollisionCandidate,
} from "./domain/resolve-container-name-collision.js";
export {
  parseManifestXmlSafely,
  ManifestXmlRejectedError,
  findChild,
  findChildren,
  findDescendants,
  childText,
  type SafeXmlElement,
} from "./adapters/safe-manifest-xml.js";
