'use client';

/**
 * A menu whose choice lives in the URL.
 *
 * The month and client filters use this, so a filtered list can be bookmarked,
 * reloaded, or reached with the back button.
 */

import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useOptimistic, useTransition, type ReactNode } from 'react';
import { InlineSelect } from './ui';

/**
 * @param props.param - The query parameter to set. Choosing the empty option removes it.
 * @param props.value - The current choice, as the server read it.
 */
export function UrlSelect({
  param,
  label,
  value,
  children,
}: {
  readonly param: string;
  readonly label: string;
  readonly value: string;
  readonly children: ReactNode;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams();
  const [pending, startTransition] = useTransition();
  // Shows the new choice at once, rather than the old one until the page arrives.
  const [shown, show] = useOptimistic(value);

  const choose = (next: string): void => {
    const params = new URLSearchParams(search);
    if (next === '') params.delete(param);
    else params.set(param, next);
    startTransition(() => {
      show(next);
      router.push(params.size === 0 ? pathname : `${pathname}?${params}`, { scroll: false });
    });
  };

  return (
    <InlineSelect
      label={label}
      value={shown}
      aria-busy={pending}
      onChange={(event) => choose(event.target.value)}
    >
      {children}
    </InlineSelect>
  );
}
