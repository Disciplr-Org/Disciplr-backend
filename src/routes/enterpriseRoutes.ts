import { Router, Request, Response, NextFunction } from 'express';
import { db } from '../db/knex.js';
import { toPublicVault, toPublicMilestone } from '../utils/mappers.js';
import { maskPii } from '../utils/privacy.js';
import { authenticate } from '../middleware/auth.js';
import { enterpriseGuard } from '../middleware/enterpriseGuard.js';

const debug = (msg: string, ...args: unknown[]) => { if (process.env.DEBUG) console.debug(msg, ...args) };
const router = Router();

router.use(authenticate, enterpriseGuard);

async function loadEnterpriseVault(id: string, enterpriseId: string) {
  return db('vaults')
    .where({ id, organization_id: enterpriseId })
    .whereNull('deleted_at')
    .first();
}

/**
 * @route GET /api/v1/enterprise/vaults/:id
 * @desc Fetches a vault by ID with strict exposure audit applied.
 */
router.get('/vaults/:id', async (req: Request, res: Response, next: NextFunction) => {
  const { id } = req.params;
  const enterpriseId = req.user!.enterpriseId!;
  
  try {
    const vault = await loadEnterpriseVault(id, enterpriseId);
    
    if (!vault) {
      return res.status(404).json({ error: 'Vault not found' });
    }

    // Audit Logging: Mask PII (creator address) in observability output
    debug('Fetching vault %s for creator %s', id, maskPii(vault.creator_address));

    // Exposure Audit: Map to public DTO to strip internal fields (e.g., created_at)
    const publicVault = toPublicVault(vault);
    
    return res.json(publicVault);
  } catch (error) {
    debug('Error fetching vault %s: %O', id, error);
    return next(error);
  }
});

/**
 * @route GET /api/v1/enterprise/vaults/:id/milestones
 * @desc Fetches milestones for a vault with strict exposure audit.
 */
router.get('/vaults/:id/milestones', async (req: Request, res: Response, next: NextFunction) => {
  const { id } = req.params;
  const enterpriseId = req.user!.enterpriseId!;
  
  try {
    const vault = await loadEnterpriseVault(id, enterpriseId);

    if (!vault) {
      return res.status(404).json({ error: 'Vault not found' });
    }

    const milestones = await db('milestones')
      .where({ vault_id: id })
      .whereNull('deleted_at');
    
    debug('Fetching %d milestones for vault %s', milestones.length, id);

    const publicMilestones = milestones.map(toPublicMilestone);
    return res.json(publicMilestones);
  } catch (error) {
    debug('Error fetching milestones for vault %s: %O', id, error);
    return next(error);
  }
});

export default router;
