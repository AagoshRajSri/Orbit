/**
 * Strict startup environment validation & immutable runtime flags.
 * Fail-closed: missing secrets or malformed booleans throw immediately.
 */

let cachedConfig = null;

/**
 * Strictly parse ALLOW_SIGNUP from "true" or "false".
 * Rejects undefined, empty strings, "1", "yes", or any other value.
 *
 * @param {string | undefined} raw
 * @returns {boolean}
 */
export function parseAllowSignup(raw) {
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Error(
    `Invalid ALLOW_SIGNUP value (${JSON.stringify(raw)}): must be strictly "true" or "false"`
  );
}

/**
 * Validate required secrets and config values against the supplied env object.
 * Does not provide fallback secrets.
 *
 * @param {Record<string, string | undefined>} [env=process.env]
 * @returns {{ allowSignup: boolean }}
 */
export function validateEnv(env = process.env) {
  const required = [
    "MONGODB_URI",
    "JWT_SECRET",
    // Constellation is still active until Commit 8
    "CONSTELLATION_PEPPER",
    // Cloudinary is still active until Commit 6
    "CLOUDINARY_CLOUD_NAME",
    "CLOUDINARY_API_KEY",
    "CLOUDINARY_SECRET_KEY",
  ];

  const missing = required.filter(
    (key) => !env[key] || String(env[key]).trim() === ""
  );
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
  }

  const allowSignup = parseAllowSignup(env.ALLOW_SIGNUP);

  if (env.NODE_ENV === "production") {
    const recommended = [
      "FRONTEND_URL",
      "OBFUSCATION_SECRET",
      "TOKEN_ENCRYPTION_SECRET",
    ];
    const missingRecommended = recommended.filter(
      (key) => !env[key] || String(env[key]).trim() === ""
    );
    if (missingRecommended.length > 0) {
      console.warn(
        `Warning: Missing optional env vars in production: ${missingRecommended.join(", ")}`
      );
    }
  }

  return Object.freeze({ allowSignup });
}

/**
 * Parse and freeze startup configuration once. Throws if invalid.
 *
 * @param {Record<string, string | undefined>} [env=process.env]
 * @returns {{ allowSignup: boolean }}
 */
export function initEnvConfig(env = process.env) {
  cachedConfig = validateEnv(env);
  return cachedConfig;
}

/**
 * Retrieve the validated startup config. Throws if initEnvConfig() was not run.
 *
 * @returns {{ allowSignup: boolean }}
 */
export function getAppConfig() {
  if (!cachedConfig) {
    throw new Error("Startup configuration has not been initialized");
  }
  return cachedConfig;
}

