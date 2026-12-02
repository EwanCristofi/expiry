import { isReservedPlatformAdminEmail } from '../server/platformAdmin.js'
import { CliSafeError } from './cliSafeError.js'

/**
 * Refuse le seed si SEED_ADMIN_EMAIL correspond à ADMIN_EMAIL (compte plateforme).
 * Appeler avant toute requête SQL susceptible de créer/modifier le compte seed.
 *
 * @param {unknown} seedEmail
 * @param {NodeJS.ProcessEnv} [env=process.env]
 */
export function assertSeedAdminEmailAllowed(seedEmail, env = process.env) {
  if (isReservedPlatformAdminEmail(seedEmail, env)) {
    throw new CliSafeError(
      'SEED_ADMIN_EMAIL entre en conflit avec ADMIN_EMAIL — refus de (ré)écrire ce compte',
      {
        code: 'SEED_EMAIL_CONFLICTS_ADMIN_EMAIL',
        step: 'seed-admin',
      },
    )
  }
}
