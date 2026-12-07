import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Checkbox } from '@/components/ui/checkbox';
import { AlertTriangle } from 'lucide-react';
import { cn } from '@/lib/utils';

/**
 * The subset of a creation form's options this card reads.
 *
 * Structural rather than tied to one options type, because the same card is rendered by the
 * Custom Token Configuration step and by the Tokenized Security Features step.
 */
export interface TransferHookConfigOptions {
    enableTransferHook?: boolean;
    transferHookInactive?: boolean;
    transferHookProgramId?: string;
}

/**
 * True when the transfer hook is enabled with an active program but no program id has been typed.
 * Forms use it to block the step, mirroring the card's inline error.
 */
export function isTransferHookProgramIdMissing(options: TransferHookConfigOptions): boolean {
    return !!options.enableTransferHook && !options.transferHookInactive && !options.transferHookProgramId?.trim();
}

interface TransferHookConfigProps {
    /**
     * Prefixes the DOM id so two instances could coexist. Custom Token omits it and keeps the
     * bare `transferHookProgramId` id it had before the card was shared.
     */
    idPrefix?: string;
    options: TransferHookConfigOptions;
    onInputChange: (field: string, value: string | boolean) => void;
    className?: string;
}

/**
 * Transfer Hook program id, or initialize inactive (no program) to attach one later.
 *
 * Render it only while the extension is enabled; the card does not check `enableTransferHook`.
 */
export function TransferHookConfig({ idPrefix, options, onInputChange, className }: TransferHookConfigProps) {
    const programIdInputId = idPrefix ? `${idPrefix}-transferHookProgramId` : 'transferHookProgramId';

    return (
        <Card className={cn('py-4', className)}>
            <CardHeader className="pb-3">
                <div className="flex items-center gap-2">
                    <div>
                        <CardTitle className="text-base">Transfer Hook</CardTitle>
                        <CardDescription className="text-xs">
                            Configure custom program execution on transfers
                        </CardDescription>
                    </div>
                </div>
            </CardHeader>
            <CardContent className="space-y-3">
                <div className="space-y-4 p-4 bg-muted/30 rounded-lg">
                    <label className="flex items-start gap-2 cursor-pointer">
                        <Checkbox
                            checked={!!options.transferHookInactive}
                            onCheckedChange={checked => {
                                onInputChange('transferHookInactive', !!checked);
                                if (checked) {
                                    onInputChange('transferHookProgramId', '');
                                }
                            }}
                        />
                        <span className="text-sm">
                            Initialize inactive (no active hook program)
                            <span className="block text-xs text-muted-foreground">
                                Reserves the Transfer Hook extension on the mint without attaching a program. You can
                                point it at a deployed hook program later via an update authority instruction, without
                                recreating the mint.
                            </span>
                        </span>
                    </label>

                    {!options.transferHookInactive && (
                        <div className="space-y-1">
                            <Label
                                htmlFor={programIdInputId}
                                className="text-xs text-muted-foreground flex items-center gap-1"
                            >
                                Hook Program ID
                                <span className="text-destructive">*</span>
                            </Label>
                            <Input
                                id={programIdInputId}
                                type="text"
                                placeholder="Enter the program address..."
                                value={options.transferHookProgramId || ''}
                                onChange={e => onInputChange('transferHookProgramId', e.target.value)}
                                className={cn(
                                    !options.transferHookProgramId?.trim() &&
                                        'border-destructive focus-visible:ring-destructive',
                                )}
                            />
                            {!options.transferHookProgramId?.trim() && (
                                <p className="text-xs text-destructive">
                                    A valid program address is required to create a token with Transfer Hook
                                </p>
                            )}
                        </div>
                    )}
                </div>
                <Alert variant="warning" className="border-amber-500/50">
                    <AlertTriangle className="h-4 w-4" />
                    <AlertDescription>
                        <p className="text-xs">
                            {options.transferHookInactive
                                ? 'The extension will be initialized with no active program. Transfers work normally until a hook program is attached later.'
                                : 'Transfer hooks require a deployed program that implements the transfer hook interface. The program must be deployed before creating the token.'}
                        </p>
                    </AlertDescription>
                </Alert>
            </CardContent>
        </Card>
    );
}
