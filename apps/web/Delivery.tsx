import { z } from 'zod';
import { journey } from './JourneyText';
import { Term } from './Seats';
import { supplyLabels } from './SupplyText';
export const delivery = z.object({
  copy: z
    .object({
      family: z.string(),
      variant: z.string(),
      description: z.string(),
      translations: z.record(z.string(), z.object({ description: z.string() })).nullish(),
    })
    .nullable(),
  revision: z.number().nullable(),
  warranty: z.number(),
  days: z.number(),
  filename: z.string().nullable(),
  deadline: z.string().nullable(),
  batch: z.uuid().nullable(),
  previous: z.array(z.uuid()),
});
export function Delivery({ info, lang }: { info: z.infer<typeof delivery>; lang: string }) {
  const w = journey(lang),
    { copy } = info;
  return (
    <details style={{ overflowWrap: 'anywhere' }}>
      <summary>{w('snapshot')}</summary>
      {copy ? (
        <>
          {copy.variant && (
            <b>
              {copy.family} · {copy.variant}
            </b>
          )}
          <p style={{ whiteSpace: 'pre-wrap' }}>
            {copy.translations?.[lang]?.description || copy.description}
          </p>
        </>
      ) : (
        <p>{w('missing')}</p>
      )}
      <p>
        {supplyLabels(lang)('warranty')} · {info.warranty}
        {info.deadline && (
          <>
            {' '}
            · {w('deadline')} {new Date(info.deadline).toLocaleString(lang)}
          </>
        )}
      </p>
      {info.days > 0 && <Term days={info.days} />}
      {info.filename && (
        <p>
          {w('version')} {info.revision} · {info.filename}
        </p>
      )}
      {info.batch && (
        <p>
          {w('batch')} · {info.batch}
        </p>
      )}
      {!!info.previous.length && (
        <p>
          {w('previous')} · {info.previous.join(' / ')}
        </p>
      )}
    </details>
  );
}
