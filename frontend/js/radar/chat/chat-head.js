/** Head of the conversation in view: who, where and how many tokens it has used. */
import { api } from '../../api.js';
import { element, icon } from '../../dom.js';
import { fmtNumber, fmtTokens, modelChip } from '../../format.js';
import { t } from '../../i18n.js';
import { agentMark } from '../status/agent-mark.js';
import { providerMeta } from '../radar-graph.js';
import { morph } from '../radar-morph.js';
import { apiLabel, projectName, sessionTitle } from '../radar-feed-rows.js';

export class ChatHead {
  constructor(onAll) {
    this.root = element('header', 'chat-head hidden');
    this.onAll = onAll;
    this.usage = null;
  }

  /** Tokens of an agent out of the period of the radar: they are asked once per conversation. */
  usageOf(session, agent) {
    const id = session.radarSessionId || session.id;
    if (this.usage?.id !== id) {
      const asked = { id, value: null };
      this.usage = asked;
      api(`/api/radar/session/${encodeURIComponent(id)}`)
        .then((detail) => {
          asked.value = detail?.session?.usage || null;
          if (this.usage === asked) this.draw(session, agent);
        })
        .catch(() => { /* An agent the radar does not know has no total to show. */ });
    }
    return this.usage.value;
  }

  /** `agent`: what the radar knows of it now, if anything. */
  draw(session, agent) {
    this.root.classList.toggle('hidden', !session);
    if (!session) {
      this.usage = null;
      return;
    }
    const text = element('div', 'chat-head-text');
    const facts = [providerMeta(session.provider).label, session.apiProvider && apiLabel(session.apiProvider), session.parentSessionId && t('feed.subagentBranch'), projectName(session.workspace)];
    text.append(element('strong', 'radar-clip', sessionTitle(session)), element('small', 'muted radar-clip', facts.filter(Boolean).join(' · ')));
    const nodes = [agentMark(session.radarSessionId || session.id, session.provider, { live: true, helper: Boolean(session.parentSessionId) }), text, modelChip(session.model)];
    const usage = agent?.usage || this.usageOf(session, agent);
    if (usage?.totalTokens) {
      const total = element('span', 'chat-tokens');
      total.append(icon('zap'), element('strong', '', fmtTokens(usage.totalTokens)), element('span', '', t('feed.tokens')));
      total.title = t('feed.tokensDetail', {
        input: fmtNumber(usage.inputTokens), output: fmtNumber(usage.outputTokens), cache: fmtNumber(usage.cacheReadTokens),
      });
      nodes.push(total);
    }
    const all = element('button', 'radar-chip chat-head-all', t('feed.viewAll'));
    all.type = 'button';
    all.onclick = () => this.onAll();
    nodes.push(all);
    morph(this.root, nodes.filter(Boolean));
  }
}
