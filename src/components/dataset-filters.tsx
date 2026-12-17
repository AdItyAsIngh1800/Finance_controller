/**
 * The client and month menus above a list that covers every dataset.
 *
 * @see docs/DESIGN.md §S-9
 */

import type { DatasetFilters } from '@/lib/clients';
import { periodLabel, periodParam } from '@/lib/period';
import { UrlSelect } from './url-select';

/** Renders nothing until there is a client to filter by. */
export function DatasetFilterBar({ filters }: { readonly filters: DatasetFilters }) {
  if (filters.clients.length === 0) return null;
  return (
    <div className="mt-6 flex flex-wrap gap-x-5 gap-y-2">
      <UrlSelect param="client" label="Client" value={filters.clientId ?? ''}>
        <option value="">All clients</option>
        {filters.clients.map((client) => (
          <option key={client.id} value={client.id}>
            {client.name}
          </option>
        ))}
      </UrlSelect>
      <UrlSelect
        param="month"
        label="Month"
        value={filters.period === null ? '' : periodParam(filters.period)}
      >
        <option value="">All months</option>
        {filters.periods.map((period) => (
          <option key={period} value={periodParam(period)}>
            {periodLabel(period)}
          </option>
        ))}
      </UrlSelect>
    </div>
  );
}
