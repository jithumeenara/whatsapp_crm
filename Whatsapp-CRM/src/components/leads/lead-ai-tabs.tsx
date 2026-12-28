'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';

type Section = { value: string; label: string; empty: string; body: ReactNode };

/**
 * The Lead AI boxes on the lead page (agent, score, reading of the chat)
 * as one tab menu, so they take one card's height instead of three.
 *
 * Each card fetches its own data and may render nothing (agent off, no score
 * yet). Panels stay mounted so a card keeps its data when the tab changes;
 * an empty panel shows its short note (CSS `peer-empty`), and when all three
 * are empty the whole menu hides (`:has`), so a lead with the agent off looks
 * as it did before. Until the user picks a tab, the first tab that has
 * something in it is the one shown (agent off but a reading present).
 */
export function LeadAiTabs({ sections }: { sections: Section[] }) {
  const [value, setValue] = useState(sections[0]?.value ?? '');
  const picked = useRef(false);
  const root = useRef<HTMLDivElement>(null);

  // The cards load on their own; watch for the first one with content.
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const choose = () => {
      if (picked.current) return;
      const bodies = [
        ...el.querySelectorAll<HTMLElement>('[data-lead-ai-body]'),
      ];
      const first = bodies.find((b) => b.childElementCount > 0)?.dataset
        .leadAiBody;
      if (first)
        setValue((v) =>
          bodies.find((b) => b.dataset.leadAiBody === v)?.childElementCount
            ? v
            : first
        );
    };
    choose();
    const watch = new MutationObserver(choose);
    watch.observe(el, { childList: true, subtree: true });
    return () => watch.disconnect();
  }, []);

  // At 360px the last tab sits past the edge: bring the open one into the
  // tab bar's view (sideways only, so the page itself never jumps).
  useEffect(() => {
    const tab = root.current?.querySelector<HTMLElement>(
      '[role="tab"][aria-selected="true"]'
    );
    const bar = tab?.closest<HTMLElement>('[data-lead-ai-bar]');
    if (!tab || !bar) return;
    const left =
      tab.getBoundingClientRect().left -
      bar.getBoundingClientRect().left +
      bar.scrollLeft;
    if (
      left < bar.scrollLeft ||
      left + tab.offsetWidth > bar.scrollLeft + bar.clientWidth
    )
      bar.scrollLeft = left - 4;
  }, [value]);

  if (sections.length === 0) return null;
  return (
    <div ref={root} className="[&:not(:has([data-lead-ai-body]>*))]:hidden">
      <Tabs
        value={value}
        onValueChange={(v) => {
          picked.current = true;
          setValue(String(v));
        }}
      >
        <div
          data-lead-ai-bar
          className="scroll-styled -mx-1 overflow-x-auto overflow-y-hidden px-1 pb-1"
        >
          <TabsList variant="line" className="h-10 w-max">
            {sections.map((s) => (
              <TabsTrigger key={s.value} value={s.value} className="px-3">
                {s.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>
        {sections.map((s) => (
          <TabsContent key={s.value} value={s.value} keepMounted>
            <div data-lead-ai-body={s.value} className="peer">
              {s.body}
            </div>
            <p className="hidden rounded-xl border border-dashed border-slate-200 px-4 py-3 text-[12px] text-slate-500 peer-empty:block dark:border-slate-700 dark:text-slate-400">
              {s.empty}
            </p>
          </TabsContent>
        ))}
      </Tabs>
    </div>
  );
}
