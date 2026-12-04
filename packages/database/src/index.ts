export { createDbConnection, DB_POOL_DEFAULTS, type DbConnectionOptions } from './connection';
export { withTxn, type TxnOptions } from './transactions';
export { isDuplicateKeyError } from './errors';
export { trusted } from './trusted';
export {
  assertSafeMongoUri,
  checkMongoTarget,
  redactUris,
  UnsafeTargetError,
  type CheckTarget,
  type MongoTarget,
} from './target-guard';
