import { defineStateMachine } from '@spectra/shared-types';
import { MEMBERSHIP_STATUSES, ORG_STATUSES } from '../models';

/** SM-008 (SRS §3.16): membership and organization state machines. */
export const membershipSM = defineStateMachine({
  name: 'Membership',
  states: MEMBERSHIP_STATUSES,
  transitions: {
    invited: ['active'],
    active: ['suspended', 'removed'],
    suspended: ['active', 'removed'],
  },
});

export const organizationSM = defineStateMachine({
  name: 'Organization',
  states: ORG_STATUSES,
  transitions: {
    active: ['suspended', 'pending_deletion'],
    suspended: ['active'],
    pending_deletion: ['deleted', 'active'],
  },
});
