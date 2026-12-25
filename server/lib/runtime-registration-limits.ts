/** Import-free, so the database read worker can use them without loading the validator. */

/** Hard ceiling on the serialized registration (UTF-8 bytes). */
export const RUNTIME_REGISTRATION_MAX_BYTES = 64 * 1024;
export const MAX_POLICY_SOURCE_DEPTH = 16;
