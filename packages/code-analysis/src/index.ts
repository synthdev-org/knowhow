export type { CodeFileAnalysis, CodeUnit, SymbolKind, DeclaredSymbol, ImportReference } from "./domain/dtos.js";
export type { CodeParser, CrossFileResolver, UnresolvedImport, ResolvedImportEdge } from "./domain/ports.js";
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
export { TypeScriptCrossFileResolver, type TypeScriptCrossFileResolverOptions } from "./adapters/typescript-cross-file-resolver.js";
export { PhpCrossFileResolver, type PhpCrossFileResolverOptions } from "./adapters/php-cross-file-resolver.js";
export { GoCrossFileResolver, type GoCrossFileResolverOptions } from "./adapters/go-cross-file-resolver.js";
export { PythonCrossFileResolver, type PythonCrossFileResolverOptions } from "./adapters/python-cross-file-resolver.js";
export { JavaCrossFileResolver, type JavaCrossFileResolverOptions } from "./adapters/java-cross-file-resolver.js";
export { KotlinCrossFileResolver, type KotlinCrossFileResolverOptions } from "./adapters/kotlin-cross-file-resolver.js";
export { checkManifestSizeCap, manifestByteLength, type ManifestSizeCapResult } from "./adapters/manifest-size-guard.js";
export {
  parseManifestXmlSafely,
  ManifestXmlRejectedError,
  findChild,
  findChildren,
  findDescendants,
  childText,
  type SafeXmlElement,
} from "./adapters/safe-manifest-xml.js";
