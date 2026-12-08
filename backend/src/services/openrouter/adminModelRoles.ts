import { REASONING_MODEL_ROLES, type ReasoningModelRole } from '../reasoning/reasoningModelPolicy';
import { chosenModelsForRole, type RoleChosenModel } from './openrouterService';

/** One row of the admin model page. */
export interface AdminModelRole {
  role: ReasoningModelRole;
  /** The model an admin set for this role on the server, if any. */
  override: string | null;
  /** The model a research run calls for this role when no override is set. */
  researchModel: string;
  /** Different models the same role uses for particular kinds of research, or outside a research run. */
  otherModels: RoleChosenModel[];
}

/**
 * Every role with the model a research run really uses for it. The page used
 * to list the server's own setting for nineteen roles; research runs take the
 * research engine's choice instead, so it showed models no run was calling and
 * left ten roles off entirely.
 */
export function adminModelRoles(overrides: Record<string, { primary?: string }>): AdminModelRole[] {
  return REASONING_MODEL_ROLES.map((role) => {
    const [first, ...others] = chosenModelsForRole(role);
    return {
      role,
      override: overrides[role]?.primary?.trim() || null,
      researchModel: first.model,
      otherModels: others,
    };
  });
}
