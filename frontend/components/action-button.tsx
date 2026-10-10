import { useId, type ComponentProps } from 'react';

/** Keep the reason visible on touch screens and available to assistive technology. */
export function ActionButton({ reason, ...props }: Omit<ComponentProps<'button'>, 'disabled'> & { reason?: string | false | null }) {
    const id = useId();
    return <span className="graph-action">
        <button {...props} disabled={!!reason} aria-describedby={reason ? id : undefined}/>
        {reason && <span id={id} className="graph-action-reason">{reason}</span>}
    </span>;
}
