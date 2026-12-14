/**
 * The one separate paid offer the Session Manager page may link to: the
 * Agent Factory Kit. The app and the Field Manual stay free; checkout for the
 * kit lives on the kit's own page, never on this one. Not in copy.ts, which
 * mirrors a design file verbatim.
 */
import { offerById } from '../../../shared/agent-offers.js';
import { formatCents } from '../../../shared/bilko-menu.js';

const offer = offerById('agent-factory-kit');
if (!offer) throw new Error('shared/agent-offers.ts has no agent-factory-kit offer');

export const KIT_AMOUNT_CENTS = offer.amountCents;

export const KIT_OFFER = {
  heading: 'Go further',
  name: 'Agent Factory Kit',
  line: 'agent personas, PRD and standards templates, a validator prompt and scheduler recipes',
  price: formatCents(offer.amountCents).replace(/\.00$/, ''),
  linkLabel: 'See the kit →',
  href: '/projects/launch-kit/agent-factory-kit/?ref=session-manager-page&utm_source=bilko-run&utm_medium=product-page&utm_campaign=agent-factory-kit',
} as const;
