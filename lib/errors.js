/**
 * Structured error contract shared by the host RPC and tool surfaces.
 *
 * McpError carries a stable code (invalid-args, not-found, ...) plus optional
 * field-level details. The RPC route turns every rejection into the
 * errorEnvelope below: the legacy string `error` stays for older browser
 * bundles, while `code` and `fields` are additive.
 *
 * Dependency-free so lib/index.js and lib/state.js share one class without
 * importing each other.
 */

/** Error carrying a stable code and optional field-level details. */
export class McpError extends Error {
  /**
   * @param {string} code - stable machine-readable classification.
   * @param {string} message - human-readable text, also sent as the legacy error string.
   * @param {Record<string, string>} [fields] - optional per-field validation details.
   */
  constructor(code, message, fields) {
    super(message);
    this.code = code;
    if (fields !== undefined) this.fields = fields;
  }
}

/**
 * RPC failure envelope: legacy string error plus the structured code and
 * optional fields. Only McpError keeps its own code and fields; every other
 * rejection classifies as internal, so a foreign system code (ENOENT, ...)
 * never leaks through the RPC contract.
 * @param {unknown} error - the caught rejection.
 * @returns {{ ok: false, error: string, code: string, fields?: Record<string, string> }} the envelope.
 */
export function errorEnvelope(error) {
  const err = error instanceof Error ? error : new Error(String(error));
  const structured = error instanceof McpError;
  return {
    ok: false,
    error: err.message,
    code: structured ? error.code : 'internal',
    ...(structured && error.fields !== undefined ? { fields: error.fields } : {}),
  };
}
