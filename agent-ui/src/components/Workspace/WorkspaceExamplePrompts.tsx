// ========= Copyright 2025-2026 @ Eigent.ai All Rights Reserved. =========
// Portions Copyright 2026 Simon Ugorji. All Rights Reserved.
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
// ========= Copyright 2025-2026 @ Eigent.ai All Rights Reserved. =========

import { useTranslation } from 'react-i18next';

interface ExamplePrompt {
  id: string;
  titleKey: string;
  titleDefault: string;
  messageKey: string;
  messageDefault: string;
}

/**
 * Example workspace prompts; `titleKey` / `messageKey` use `layout.*` i18n keys.
 */
const WORKSPACE_EXAMPLE_PROMPTS: readonly ExamplePrompt[] = [
  {
    id: 'it-ticket-creation',
    titleKey: 'layout.it-ticket-creation',
    titleDefault: 'Help me complete an online form',
    messageKey: 'layout.it-ticket-creation-message',
    messageDefault:
      'Access the ticket management system at https://eiti.eigent.ai/ and add a new ticket into our system with Browser Agent:\n\nAffected User: Alice Johnson\nAssignment Group: Software Services Team\nAssigned To: Michael Brown\nPriority: 4 – Low | Urgency: 3 – Medium | Impact: 4 – Low\nAffected Service: Software Services\nIssue: Application Performance Degradation\nDescription:\nThe affected user reports slow response times and intermittent timeouts when accessing internal software applications during normal business hours.\n\nOnce done, navigate to the "In Progress" tickets list view and extract the visible ticket data from the list (Number, User, Priority, State, Issue columns). Use browser console JavaScript to capture the table data if no export button is available. Save the extracted data as a CSV file.\n\nFinally, generate a statistical report based on the extracted data:\n1. Analyze ticket distribution by Priority level (Critical/High/Moderate/Low)\n2. Parse any dollar amounts mentioned in the Issue text (e.g., "$50M", "$3.2M") as estimated financial impact\n3. Create an HTML report with bar charts showing:\n   - Ticket count by Priority\n   - Estimated financial impact by Priority (parsed from Issue text)\nInclude a "Data Notes" section explaining that financial impact values were parsed from Issue description text since no dedicated financial field exists in the system.',
  },
  {
    id: 'bank-transfer-csv-analysis',
    titleKey: 'layout.bank-transfer-csv-analysis',
    titleDefault: 'Bank Transfer CSV Analysis and Visualization',
    messageKey: 'layout.bank-transfer-csv-analysis-message',
    messageDefault:
      'Create a mock bank transfer CSV file include 10 columns and 10 rows. Read the generated CSV file and summarize the data, generate a chart to visualize relevant trends or insights from the data.',
  },
  {
    id: 'find-duplicate-files',
    titleKey: 'layout.find-duplicate-files',
    titleDefault: 'Please Help Organize My Desktop',
    messageKey: 'layout.find-duplicate-files-message',
    messageDefault: 'Please help organize my desktop.',
  },
];

/** Design-mode starters: each is a plain brief Juice can turn into a screen. */
const DESIGN_EXAMPLE_PROMPTS: readonly ExamplePrompt[] = [
  {
    id: 'design-dream-journal',
    titleKey: 'layout.design-prompt-dream-journal',
    titleDefault: 'Mobile app: dream journal',
    messageKey: 'layout.design-prompt-dream-journal-message',
    messageDefault:
      'Design a mobile app called Dream Book. Three screens: record a dream by typing or holding a mic, a live matching state, then a match result with a short explanation and a save action.',
  },
  {
    id: 'design-delivery-dashboard',
    titleKey: 'layout.design-prompt-delivery-dashboard',
    titleDefault: 'Web dashboard: deliveries',
    messageKey: 'layout.design-prompt-delivery-dashboard-message',
    messageDefault:
      "Design a web dashboard for a small delivery business: today's orders, revenue, late deliveries, and a table of the last ten orders with status chips.",
  },
  {
    id: 'design-coffee-landing',
    titleKey: 'layout.design-prompt-coffee-landing',
    titleDefault: 'Landing page: coffee subscription',
    messageKey: 'layout.design-prompt-coffee-landing-message',
    messageDefault:
      'Design a landing page for a coffee subscription. Hero with the monthly price, three feature blocks, and a sign-up button. Warm and calm, one accent color.',
  },
];

export interface WorkspaceExamplePromptsProps {
  onSelectPrompt: (prompt: string) => void;
  /** When true, cards do not respond to clicks (e.g. no model configured). */
  disabled?: boolean;
  /** `design` swaps in briefs that exercise a design session. */
  variant?: 'default' | 'design';
}

/**
 * Full-width (max 900px) grid of starter prompt cards for the workspace landing.
 */
export function WorkspaceExamplePrompts({
  onSelectPrompt,
  disabled = false,
  variant = 'default',
}: WorkspaceExamplePromptsProps) {
  const { t } = useTranslation();
  const prompts =
    variant === 'design'
      ? DESIGN_EXAMPLE_PROMPTS
      : WORKSPACE_EXAMPLE_PROMPTS;

  return (
    <div className="mx-auto flex min-h-full w-full max-w-[600px] flex-col pb-4">
      <div className="flex w-full flex-col gap-4">
        {prompts.map((item) => (
          <button
            key={item.id}
            type="button"
            onClick={() =>
              onSelectPrompt(
                t(item.messageKey, { defaultValue: item.messageDefault })
              )
            }
            disabled={disabled}
            className="hover:bg-ds-bg-neutral-strong-default/40 rounded-xl border border-solid border-ds-border-neutral-subtle-default bg-ds-bg-neutral-strong-default p-3 text-center opacity-50 transition-opacity duration-200 hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ds-ring-neutral-default-focus disabled:pointer-events-none disabled:opacity-30"
          >
            <span className="block text-body-sm font-semibold leading-snug text-ds-text-neutral-default-default">
              {t(item.titleKey, { defaultValue: item.titleDefault })}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}
