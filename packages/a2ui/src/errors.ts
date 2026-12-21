/** Where an error happened. */
export interface A2uiErrorContext {
  /** RFC 6901 JSON Pointer to the offending field or data path. */
  path?: string;
  /** The surface the error belongs to. */
  surfaceId?: string;
}

/**
 * Base class of every error this package raises. `code` is a
 * machine-readable category, for example `"VALIDATION_ERROR"`. Catch it with
 * `instanceof A2uiError`, or a subclass for one category.
 *
 * @example
 * ```ts
 * throw new A2uiError("Failed to process payload", "PROCESSING_ERROR");
 * ```
 */
export class A2uiError extends Error {
  readonly code: string;
  path?: string;
  surfaceId?: string;

  /**
   * @param message - Human-readable description.
   * @param code - Category code. Defaults to `"UNKNOWN_ERROR"`.
   * @param context - Optional `path` and `surfaceId`.
   */
  constructor(
    message: string,
    code = "UNKNOWN_ERROR",
    context?: A2uiErrorContext,
  ) {
    super(message);
    this.name = "A2uiError";
    this.code = code;
    if (context?.path !== undefined) this.path = context.path;
    if (context?.surfaceId !== undefined) this.surfaceId = context.surfaceId;
  }
}

/** A message or a component's props failed validation. */
export class A2uiValidationError extends A2uiError {
  readonly details?: unknown;

  /**
   * @param message - Description of the failure.
   * @param details - Extra data, for example the list of schema issues.
   * @param code - Category code. Defaults to `"VALIDATION_ERROR"`.
   * @param context - Optional `path` and `surfaceId`.
   */
  constructor(
    message: string,
    details?: unknown,
    code = "VALIDATION_ERROR",
    context?: A2uiErrorContext,
  ) {
    super(message, code, context);
    this.name = "A2uiValidationError";
    this.details = details;
  }
}

/** A data model read or write failed (bad path, type mismatch). Code `"DATA_ERROR"`. */
export class A2uiDataError extends A2uiError {
  /**
   * @param message - Description of the failure.
   * @param path - The data model path of the failed write.
   * @param surfaceId - The surface of the data model.
   */
  constructor(message: string, path?: string, surfaceId?: string) {
    super(message, "DATA_ERROR", { path, surfaceId });
    this.name = "A2uiDataError";
  }
}

/** A string template or function call failed to evaluate. Code `"EXPRESSION_ERROR"`. */
export class A2uiExpressionError extends A2uiError {
  readonly expression?: string;
  readonly details?: unknown;

  /**
   * @param message - Description of the failure.
   * @param expression - The expression that failed.
   * @param details - Extra data, for example the original error.
   * @param context - Optional `path` and `surfaceId`.
   */
  constructor(
    message: string,
    expression?: string,
    details?: unknown,
    context?: A2uiErrorContext,
  ) {
    super(message, "EXPRESSION_ERROR", context);
    this.name = "A2uiExpressionError";
    this.expression = expression;
    this.details = details;
  }
}

/** A structural problem in the surface state (missing surface, duplicate id). Code `"STATE_ERROR"`. */
export class A2uiStateError extends A2uiError {
  /**
   * @param message - Description of the failure.
   * @param context - Optional `path` and `surfaceId`.
   */
  constructor(message: string, context?: A2uiErrorContext) {
    super(message, "STATE_ERROR", context);
    this.name = "A2uiStateError";
  }
}

/** A catalog could not be found or used. */
export class A2uiCatalogError extends A2uiError {
  /**
   * @param message - Description of the failure.
   * @param code - Category code. Defaults to `"CATALOG_ERROR"`.
   * @param context - Optional `path` and `surfaceId`.
   */
  constructor(
    message: string,
    code = "CATALOG_ERROR",
    context?: A2uiErrorContext,
  ) {
    super(message, code, context);
    this.name = "A2uiCatalogError";
  }
}

/** The component tree failed an integrity check (duplicate ids, dangling refs, cycles, missing root). */
export class A2uiIntegrityError extends A2uiValidationError {
  /**
   * @param message - Description of the failure.
   * @param details - Extra data, for example the offending ids.
   * @param code - Category code. Defaults to `"INTEGRITY_ERROR"`.
   * @param context - Optional `path` and `surfaceId`.
   */
  constructor(
    message: string,
    details?: unknown,
    code = "INTEGRITY_ERROR",
    context?: A2uiErrorContext,
  ) {
    super(message, details, code, context);
    this.name = "A2uiIntegrityError";
  }
}

/** A depth or recursion limit was exceeded. */
export class A2uiRecursionError extends A2uiValidationError {
  /**
   * @param message - Description of the failure.
   * @param details - Extra data, for example the depth reached.
   * @param code - Category code. Defaults to `"RECURSION_ERROR"`.
   * @param context - Optional `path` and `surfaceId`.
   */
  constructor(
    message: string,
    details?: unknown,
    code = "RECURSION_ERROR",
    context?: A2uiErrorContext,
  ) {
    super(message, details, code, context);
    this.name = "A2uiRecursionError";
  }
}
