'use client';

/**
 * Adding an account for one month (docs/DESIGN.md §S-2).
 *
 * Choosing a client and adding one are kept apart. A single box that did both
 * would turn a misspelt name into a second client without saying so.
 */

import { useRouter } from 'next/navigation';
import { useState, useTransition, type FormEvent } from 'react';
import { createDataset } from '@/app/actions/datasets';
import type { ClientOption } from '@/lib/clients';
import { periodLabel, periodParam } from '@/lib/period';
import { Button, Field, Notice, SelectField } from './ui';

/**
 * @param props.clients - Clients that can be chosen.
 * @param props.periods - Months that can be chosen, newest first.
 * @param props.period - The month being looked at, chosen to begin with.
 */
export function NewDatasetForm({
  clients,
  periods,
  period,
}: {
  readonly clients: readonly ClientOption[];
  readonly periods: readonly string[];
  readonly period: string;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [clientId, setClientId] = useState(clients[0]?.id ?? '');
  const [newClient, setNewClient] = useState('');
  const [name, setName] = useState('');
  const isNew = clientId === '';

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    // Submitted by hand rather than as a form action: React clears the form
    // after an action, and a refused name should stay to be corrected.
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    startTransition(async () => {
      setError(null);
      const result = await createDataset(form);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setName('');
      setNewClient('');
      // A client's accounts are usually added one after another.
      setClientId(result.clientId);
      // Show the month it went into, which may not be the one on screen.
      router.push(`/datasets?month=${result.month}`, { scroll: false });
    });
  };

  return (
    <form onSubmit={submit} className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
      <SelectField
        label="Client"
        name="clientId"
        value={clientId}
        onChange={(event) => setClientId(event.target.value)}
      >
        {clients.map((client) => (
          <option key={client.id} value={client.id}>
            {client.name}
          </option>
        ))}
        <option value="">Add a new client…</option>
      </SelectField>
      {isNew && (
        <Field
          label="New client’s name"
          name="newClient"
          required
          maxLength={120}
          placeholder="Acme Traders"
          autoComplete="off"
          value={newClient}
          onChange={(event) => setNewClient(event.target.value)}
        />
      )}
      <Field
        label="Account name"
        name="name"
        required
        maxLength={120}
        placeholder="HDFC current"
        autoComplete="off"
        value={name}
        onChange={(event) => setName(event.target.value)}
      />
      <SelectField label="Type" name="domain" defaultValue="bank">
        <option value="bank">Bank statement</option>
        <option value="settlement">Processor settlement</option>
      </SelectField>
      <SelectField key={period} label="Month" name="month" defaultValue={periodParam(period)}>
        {periods.map((choice) => (
          <option key={choice} value={periodParam(choice)}>
            {periodLabel(choice)}
          </option>
        ))}
      </SelectField>
      <div className="flex items-end">
        <Button type="submit" variant="primary" className="w-full sm:w-auto" disabled={pending}>
          {pending ? 'Adding…' : 'Add account'}
        </Button>
      </div>
      {error !== null && (
        <Notice tone="error" className="sm:col-span-2 lg:col-span-4">
          {error}
        </Notice>
      )}
    </form>
  );
}
