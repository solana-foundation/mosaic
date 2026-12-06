'use client';

import { useState, useEffect } from 'react';
import { Button } from '@/components/ui/button';
import { useConnector } from '@solana/connector/react';
import { useConnectorSigner } from '@/features/wallet/hooks/use-connector-signer';
import { TokenDisplay } from '@/types/token';
import { Switch } from '@/components/ui/switch';
import { AmountInput } from '@/components/shared/form/amount-input';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Tooltip, TooltipTrigger, TooltipContent } from '@/components/ui/tooltip';
import { AlertTriangle, HelpCircle } from 'lucide-react';
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
    useTokenExtensionStore,
    usePauseState,
    useScaledUiAmountState,
    useTransferHookState,
} from '@/stores/token-extension-store';
import { resolveScaledUiMultiplier } from '@solana/mosaic-sdk';
import { formatInterestRate, formatScaledUiMultiplier, formatTransferFee } from '@/lib/token/extension-rates';
import { checkTransferHookProgram, getTransferHookProgramIdError } from '@/features/token-management/lib/transfer-hook';
import { humanizeError } from '@/lib/errors';

interface TokenExtensionsProps {
    token: TokenDisplay;
}

interface ExtensionConfig {
    displayName: string;
    description: string;
    helpText: string;
    type: 'address' | 'toggle' | 'number' | 'readonly' | 'pausable' | 'transferHook';
    editable?: boolean;
    getDisplayValue?: (token: TokenDisplay) => string | number | boolean | undefined;
}

// Extension configuration map - maps SDK extension names to display config
const EXTENSION_CONFIG: Record<string, ExtensionConfig> = {
    TokenMetadata: {
        displayName: 'Metadata',
        description: 'Token name, symbol, and metadata stored directly in the mint.',
        helpText:
            'Stores token metadata (name, symbol, URI) directly on-chain. This is immutable after creation unless an update authority is set.',
        type: 'readonly',
    },
    MetadataPointer: {
        displayName: 'Metadata Pointer',
        description: "Points to where the token's name, symbol, and metadata are stored.",
        helpText:
            'Points to where metadata is stored. Can point to the mint itself or an external account. Used to establish canonical metadata location.',
        type: 'address',
        getDisplayValue: token => token.metadataUri,
    },
    PausableConfig: {
        displayName: 'Pausable',
        description: 'Lets an authority pause all token transfers globally.',
        helpText:
            'When paused, all token transfers are halted. Only the pause authority can pause/unpause. Toggle to change the pause state.',
        type: 'pausable', // Special type for interactive pause toggle
        getDisplayValue: () => true,
    },
    DefaultAccountState: {
        displayName: 'Default Account State',
        description: 'Configures default state (Frozen/Initialized) for new accounts.',
        helpText:
            'New token accounts are created in this state (Frozen or Initialized). Cannot be changed after mint creation. Frozen by default enables allowlist mode.',
        type: 'readonly',
        getDisplayValue: () => true,
    },
    ConfidentialTransferMint: {
        displayName: 'Confidential Balances',
        description: 'Enables confidential transfer functionality for privacy.',
        helpText:
            'Enables encrypted token balances and transfers for privacy. Balances are hidden from public view. Requires special handling in wallets and dApps.',
        type: 'readonly',
        getDisplayValue: () => true,
    },
    ScaledUiAmountConfig: {
        displayName: 'Scaled UI Amount',
        description: 'Change how balances appear (cosmetic only)',
        helpText:
            'Multiplier that changes how balances display in UIs. Does not affect actual token amounts. Useful for displaying fractional shares or adjusting decimal precision.',
        type: 'number',
        editable: true,
        getDisplayValue: token =>
            formatScaledUiMultiplier(
                token.scaledUiMultiplier,
                token.scaledUiNewMultiplier,
                token.scaledUiNewMultiplierEffectiveTimestamp,
            ),
    },
    PermanentDelegate: {
        displayName: 'Permanent Delegate',
        description: 'A permanent authority with full control over all token accounts.',
        helpText:
            'Grants an address permanent delegate authority over all token accounts. Can transfer or burn tokens from any account. Commonly used for compliance and recovery features.',
        type: 'address',
        getDisplayValue: token => token.permanentDelegateAuthority,
    },
    TransferFeeConfig: {
        displayName: 'Transfer Fee',
        description: 'Assesses a fee on every token transfer.',
        helpText:
            'Automatically deducts a fee from every transfer. Fees accumulate in recipient accounts and can be withdrawn by the withdraw authority. Requires transfer_checked instructions.',
        type: 'readonly',
        // '—' rather than 'Enabled' when the fee couldn't be read
        getDisplayValue: token =>
            formatTransferFee(token.transferFeeBasisPoints, token.transferFeeMaximum, token.decimals, token.symbol) ??
            '—',
    },
    InterestBearingConfig: {
        displayName: 'Interest Bearing',
        description: 'Tokens accrue interest over time (cosmetic only).',
        helpText:
            'Tokens continuously accrue interest based on a configured rate. Interest is calculated on-chain but displayed cosmetically - no new tokens are minted.',
        type: 'readonly',
        getDisplayValue: token => formatInterestRate(token.interestRate) ?? '—',
    },
    NonTransferable: {
        displayName: 'Non-Transferable',
        description: 'Tokens cannot be transferred to other accounts (soul-bound).',
        helpText:
            'Tokens are permanently bound to the account they are minted to. Cannot be transferred, but can be burned or the account can be closed. Used for achievements, credentials, or identity tokens.',
        type: 'readonly',
        getDisplayValue: () => true,
    },
    TransferHook: {
        displayName: 'Transfer Hook',
        description: 'Custom program logic executed on every transfer.',
        helpText:
            'Executes custom program logic on every transfer. Used for royalties, additional validation, or custom transfer logic. Requires a deployed program implementing the transfer hook interface. Set the program id to attach a hook, or clear it to leave the extension inactive.',
        type: 'transferHook',
        editable: true,
        getDisplayValue: token => token.transferHookProgramId,
    },
};

function truncateAddress(address: string): string {
    return `${address.slice(0, 8)}... ${address.slice(-7)}`;
}

export function TokenExtensions({ token }: TokenExtensionsProps) {
    const { connected, selectedAccount, cluster } = useConnector();

    if (connected && selectedAccount && cluster) {
        return <ManageTokenExtensionsWithWallet token={token} />;
    }

    return (
        <div className="rounded-2xl border bg-card p-8 flex items-center justify-center">
            <div className="text-center text-muted-foreground">
                <p className="font-medium mb-1">Wallet Required</p>
                <p className="text-sm">Please connect your wallet to manage token extensions.</p>
            </div>
        </div>
    );
}

function ManageTokenExtensionsWithWallet({ token }: { token: TokenDisplay }) {
    const { selectedAccount, cluster } = useConnector();
    const transactionSendingSigner = useConnectorSigner();

    // Scaled UI Amount local state for edit mode
    const [showScaledUiEditor, setShowScaledUiEditor] = useState(false);
    const [newMultiplier, setNewMultiplier] = useState<string>('');

    // Transfer Hook local state for edit mode (the current value itself lives in the
    // centralized store so it survives tab switches/remounts instead of reverting to a
    // stale prop on unmount).
    const [showTransferHookEditor, setShowTransferHookEditor] = useState(false);
    const [newTransferHookProgramId, setNewTransferHookProgramId] = useState<string>('');
    // Pre-attach check of the hook program (HOO-1963): in flight, and the problems awaiting confirmation
    const [isCheckingHookProgram, setIsCheckingHookProgram] = useState(false);
    const [unverifiedHookProgram, setUnverifiedHookProgram] = useState<{
        programId: string;
        problems: string[];
    } | null>(null);

    // Get pause state from centralized store
    const { isPaused, isUpdating: isPauseUpdating, error: pauseError } = usePauseState(token.address);
    const { fetchPauseState, togglePause } = useTokenExtensionStore();

    // Get scaled UI state from centralized store
    const {
        multiplier: updatedMultiplier,
        isUpdating: isScaledUiUpdating,
        error: scaledUiError,
    } = useScaledUiAmountState(token.address);
    const { updateScaledUiMultiplier, updateExtensionField } = useTokenExtensionStore();

    // Re-render when a scheduled multiplier change takes effect, so an idle page stops showing it as pending
    const [, setScaledUiTick] = useState(0);
    const { scaledUiMultiplier, scaledUiNewMultiplier, scaledUiNewMultiplierEffectiveTimestamp } = token;
    useEffect(() => {
        const scheduled = resolveScaledUiMultiplier({
            multiplier: scaledUiMultiplier,
            newMultiplier: scaledUiNewMultiplier,
            newMultiplierEffectiveTimestamp: scaledUiNewMultiplierEffectiveTimestamp,
        })?.scheduled;
        // Nothing pending: no change scheduled, or it already renders as applied
        if (!scheduled || scheduled.active) return;
        const delayMs = Number(scheduled.effectiveAt) * 1000 - Date.now();
        // Skip delays beyond setTimeout's 32-bit limit (~24.8 days)
        if (delayMs > 2 ** 31 - 1 - 1000) return;
        // 1s of slack so the render lands strictly after the effective second
        const timer = setTimeout(() => setScaledUiTick(tick => tick + 1), delayMs + 1000);
        return () => clearTimeout(timer);
    }, [scaledUiMultiplier, scaledUiNewMultiplier, scaledUiNewMultiplierEffectiveTimestamp]);

    // Get transfer hook state from centralized store
    const {
        programId: currentTransferHookProgramId,
        loaded: isTransferHookLoaded,
        isUpdating: isTransferHookUpdating,
        error: transferHookError,
    } = useTransferHookState(token.address);
    const { updateTransferHookProgram, fetchTransferHookState } = useTokenExtensionStore();

    // Fetch pause state on mount if token has pausable extension
    useEffect(() => {
        if (token.address && token.extensions?.some(ext => ext === 'Pausable' || ext === 'PausableConfig')) {
            fetchPauseState(token.address, cluster?.url || '');
        }
    }, [token.address, token.extensions, cluster?.url, fetchPauseState]);

    // Handle pause toggle using store
    const handlePauseToggle = async () => {
        if (!token.address || !transactionSendingSigner || !selectedAccount) return;

        await togglePause(
            token.address,
            {
                pauseAuthority: token.pausableAuthority,
                feePayer: selectedAccount,
                rpcUrl: cluster?.url || '',
            },
            transactionSendingSigner,
        );
    };

    // Handle scaled UI multiplier update using store
    const handleSaveMultiplier = async () => {
        if (!token.address || !transactionSendingSigner) {
            updateExtensionField(token.address || '', 'scaledUiAmount', { error: 'Wallet not connected' });
            return;
        }

        const trimmedValue = newMultiplier.trim();
        if (!trimmedValue) {
            updateExtensionField(token.address, 'scaledUiAmount', { error: 'Please enter a multiplier value' });
            return;
        }

        const multiplier = parseFloat(trimmedValue);
        if (!Number.isFinite(multiplier) || multiplier <= 0) {
            updateExtensionField(token.address, 'scaledUiAmount', {
                error: 'Please enter a valid multiplier greater than 0',
            });
            return;
        }

        const success = await updateScaledUiMultiplier(
            token.address,
            { multiplier, rpcUrl: cluster?.url },
            transactionSendingSigner,
        );

        if (success) {
            setNewMultiplier('');
            setShowScaledUiEditor(false);
        }
    };

    // Handle transfer hook program id update (or clearing it back to inactive) using store
    const handleSaveTransferHook = async (clear: boolean) => {
        if (!token.address) {
            return;
        }
        if (!transactionSendingSigner) {
            updateExtensionField(token.address, 'transferHook', { error: 'Wallet not connected' });
            return;
        }

        const trimmedValue = newTransferHookProgramId.trim();
        if (!clear && !trimmedValue) {
            updateExtensionField(token.address, 'transferHook', {
                error: 'Enter a program id, or clear the hook instead',
            });
            return;
        }
        if (clear) {
            await submitTransferHookProgram(null);
            return;
        }

        const programIdError = getTransferHookProgramIdError(trimmedValue);
        if (programIdError) {
            updateExtensionField(token.address, 'transferHook', { error: programIdError });
            return;
        }

        // Token-2022 calls the hook on every transfer, so check the program before attaching it:
        // block an account that can never be a program, and ask before attaching one that isn't ready.
        updateExtensionField(token.address, 'transferHook', { error: null });
        setIsCheckingHookProgram(true);
        const problems: string[] = [];
        try {
            const check = await checkTransferHookProgram({
                mint: token.address,
                programId: trimmedValue,
                rpcUrl: cluster?.url,
            });
            if (check.program === 'not-executable') {
                updateExtensionField(token.address, 'transferHook', {
                    error: 'This address is an account, not an executable program. Attaching it would make every transfer of this token fail.',
                });
                return;
            }
            if (check.program === 'missing') {
                problems.push(
                    'No program is deployed at this address on the current network. Every transfer of this token will fail until one is.',
                );
            } else if (check.validationAccount.status === 'missing') {
                problems.push(
                    `The program has not initialised its extra-account-metas validation account for this token (${check.validationAccount.address}). Transfers will fail until it is initialised under this program.`,
                );
            } else if (check.validationAccount.status === 'wrong-owner') {
                problems.push(
                    `The extra-account-metas validation account for this token (${check.validationAccount.address}) exists but is not owned by this program. Transfers will fail.`,
                );
            }
        } catch (error) {
            problems.push(`The program could not be checked: ${humanizeError(error)}`);
        } finally {
            setIsCheckingHookProgram(false);
        }

        if (problems.length > 0) {
            setUnverifiedHookProgram({ programId: trimmedValue, problems });
            return;
        }
        await submitTransferHookProgram(trimmedValue);
    };

    // Sends the transfer hook update: attach `programId`, or detach the current program when null
    const submitTransferHookProgram = async (programId: string | null) => {
        if (!token.address || !transactionSendingSigner) return;

        const success = await updateTransferHookProgram(
            token.address,
            { programId, rpcUrl: cluster?.url },
            transactionSendingSigner,
        );

        if (success) {
            setNewTransferHookProgramId('');
            setShowTransferHookEditor(false);
        }
    };

    // Get extensions that are present and have config
    const presentExtensions = (token.extensions || [])
        .map(extName => {
            const sdkName = mapDisplayNameToSdkName(extName);
            const config = EXTENSION_CONFIG[sdkName];
            return config ? { sdkName, displayName: extName, config } : null;
        })
        .filter((ext): ext is NonNullable<typeof ext> => ext !== null);

    if (presentExtensions.length === 0) {
        return (
            <div className="rounded-2xl border bg-card overflow-hidden">
                <div className="p-5 pb-4">
                    <h3 className="font-semibold text-foreground text-lg">Token Extensions</h3>
                    <p className="text-sm text-muted-foreground mt-1">Configure token-level settings</p>
                </div>
                <div className="px-5 pb-8 text-center text-muted-foreground">No extensions enabled on this token.</div>
            </div>
        );
    }

    return (
        <div className="rounded-3xl border bg-card overflow-hidden">
            {/* Header */}
            <div className="p-5 pb-4">
                <h3 className="font-semibold text-foreground text-lg">Extensions</h3>
                <p className="text-sm text-muted-foreground mt-1">Configure token-level settings</p>
            </div>

            {/* Extensions List */}
            <div className="p-2">
                <div className="bg-muted/50 border border-border rounded-2xl">
                    <div className="divide-y divide-border">
                        {presentExtensions.map(({ sdkName, config }) => {
                            // A multiplier just updated from this page supersedes the fetched one
                            const value =
                                sdkName === 'ScaledUiAmountConfig' && updatedMultiplier !== null
                                    ? String(updatedMultiplier)
                                    : config.getDisplayValue?.(token);

                            return (
                                <div key={sdkName} className="p-5">
                                    {sdkName === 'TransferHook' && showTransferHookEditor ? (
                                        // Transfer Hook Edit Mode
                                        <div className="space-y-4">
                                            <div>
                                                <div className="flex items-center gap-1.5">
                                                    <h4 className="font-semibold text-foreground">
                                                        {config.displayName}
                                                    </h4>
                                                    <Tooltip>
                                                        <TooltipTrigger asChild>
                                                            <HelpCircle className="h-4 w-4 text-muted-foreground cursor-help" />
                                                        </TooltipTrigger>
                                                        <TooltipContent className="max-w-xs">
                                                            {config.helpText}
                                                        </TooltipContent>
                                                    </Tooltip>
                                                </div>
                                                <p className="text-sm text-muted-foreground mt-0.5">
                                                    {config.description}
                                                </p>
                                            </div>
                                            <div className="space-y-3">
                                                <div className="space-y-1">
                                                    <label className="text-xs text-muted-foreground">
                                                        Hook Program ID
                                                    </label>
                                                    <input
                                                        type="text"
                                                        placeholder="Enter the program address..."
                                                        value={newTransferHookProgramId}
                                                        onChange={e => setNewTransferHookProgramId(e.target.value)}
                                                        disabled={isTransferHookUpdating || isCheckingHookProgram}
                                                        className="w-full h-10 rounded-xl border border-input bg-background px-3 py-2 text-sm font-mono ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                                                    />
                                                    <p className="text-xs text-muted-foreground">
                                                        Leave blank and click Clear to detach the current program and
                                                        leave the extension inactive.
                                                    </p>
                                                </div>
                                                {transferHookError && (
                                                    <Alert variant="destructive">
                                                        <AlertDescription>{transferHookError}</AlertDescription>
                                                    </Alert>
                                                )}
                                                <div className="flex items-center gap-2">
                                                    <Button
                                                        size="sm"
                                                        className="h-10 px-4 rounded-xl"
                                                        onClick={() => handleSaveTransferHook(false)}
                                                        disabled={
                                                            isTransferHookUpdating ||
                                                            isCheckingHookProgram ||
                                                            !newTransferHookProgramId.trim()
                                                        }
                                                    >
                                                        {isCheckingHookProgram
                                                            ? 'Checking program...'
                                                            : isTransferHookUpdating
                                                              ? 'Saving...'
                                                              : 'Save'}
                                                    </Button>
                                                    <Button
                                                        variant="outline"
                                                        size="sm"
                                                        className="h-10 px-4 rounded-xl"
                                                        onClick={() => handleSaveTransferHook(true)}
                                                        disabled={
                                                            isTransferHookUpdating ||
                                                            isCheckingHookProgram ||
                                                            !currentTransferHookProgramId
                                                        }
                                                    >
                                                        Clear
                                                    </Button>
                                                    <Button
                                                        variant="secondary"
                                                        size="sm"
                                                        className="h-10 px-4 rounded-xl"
                                                        onClick={() => {
                                                            setShowTransferHookEditor(false);
                                                            setNewTransferHookProgramId('');
                                                            if (token.address) {
                                                                updateExtensionField(token.address, 'transferHook', {
                                                                    error: null,
                                                                });
                                                            }
                                                        }}
                                                        disabled={isTransferHookUpdating || isCheckingHookProgram}
                                                    >
                                                        Cancel
                                                    </Button>
                                                </div>
                                            </div>
                                        </div>
                                    ) : sdkName === 'ScaledUiAmountConfig' && showScaledUiEditor ? (
                                        // Scaled UI Amount Edit Mode
                                        <div className="space-y-4">
                                            <div>
                                                <div className="flex items-center gap-1.5">
                                                    <h4 className="font-semibold text-foreground">
                                                        {config.displayName}
                                                    </h4>
                                                    <Tooltip>
                                                        <TooltipTrigger asChild>
                                                            <HelpCircle className="h-4 w-4 text-muted-foreground cursor-help" />
                                                        </TooltipTrigger>
                                                        <TooltipContent className="max-w-xs">
                                                            {config.helpText}
                                                        </TooltipContent>
                                                    </Tooltip>
                                                </div>
                                                <p className="text-sm text-muted-foreground mt-0.5">
                                                    {config.description}
                                                </p>
                                            </div>
                                            <div className="space-y-3">
                                                <AmountInput
                                                    label="Multiplier"
                                                    value={newMultiplier}
                                                    onChange={setNewMultiplier}
                                                    placeholder="0.005"
                                                    disabled={isScaledUiUpdating}
                                                    showValidation={false}
                                                />
                                                {scaledUiError && (
                                                    <Alert variant="destructive">
                                                        <AlertDescription>{scaledUiError}</AlertDescription>
                                                    </Alert>
                                                )}
                                                <div className="flex items-center gap-2">
                                                    <Button
                                                        size="sm"
                                                        className="h-10 px-4 rounded-xl"
                                                        onClick={handleSaveMultiplier}
                                                        disabled={isScaledUiUpdating || !newMultiplier.trim()}
                                                    >
                                                        {isScaledUiUpdating ? 'Saving...' : 'Save'}
                                                    </Button>
                                                    <Button
                                                        variant="secondary"
                                                        size="sm"
                                                        className="h-10 px-4 rounded-xl"
                                                        onClick={() => {
                                                            setShowScaledUiEditor(false);
                                                            setNewMultiplier('');
                                                            if (token.address) {
                                                                updateExtensionField(token.address, 'scaledUiAmount', {
                                                                    error: null,
                                                                });
                                                            }
                                                        }}
                                                        disabled={isScaledUiUpdating}
                                                    >
                                                        Cancel
                                                    </Button>
                                                </div>
                                            </div>
                                        </div>
                                    ) : (
                                        // View Mode
                                        <div className="flex items-center justify-between gap-4">
                                            <div className="flex-1 min-w-0">
                                                <div className="flex items-center gap-1.5">
                                                    <h4 className="font-semibold text-foreground">
                                                        {config.displayName}
                                                    </h4>
                                                    <Tooltip>
                                                        <TooltipTrigger asChild>
                                                            <HelpCircle className="h-4 w-4 text-muted-foreground cursor-help" />
                                                        </TooltipTrigger>
                                                        <TooltipContent className="max-w-xs">
                                                            {config.helpText}
                                                        </TooltipContent>
                                                    </Tooltip>
                                                </div>
                                                <p className="text-sm text-muted-foreground mt-0.5">
                                                    {config.description}
                                                </p>
                                            </div>
                                            <div className="flex items-center gap-2 shrink-0">
                                                {config.type === 'address' && value && typeof value === 'string' && (
                                                    <div className="px-3 py-2 bg-muted rounded-xl font-mono text-sm">
                                                        {truncateAddress(value)}
                                                    </div>
                                                )}
                                                {config.type === 'toggle' && (
                                                    <Switch checked={value === true} disabled />
                                                )}
                                                {config.type === 'pausable' && (
                                                    <div className="flex items-center gap-2">
                                                        {pauseError && (
                                                            <span className="text-xs text-destructive max-w-[200px] truncate">
                                                                {pauseError}
                                                            </span>
                                                        )}
                                                        <Switch
                                                            checked={isPaused}
                                                            disabled={isPauseUpdating}
                                                            onCheckedChange={handlePauseToggle}
                                                        />
                                                    </div>
                                                )}
                                                {config.type === 'number' && (
                                                    <div className="px-3 py-2 bg-muted rounded-xl font-mono text-sm">
                                                        {value ?? '—'}
                                                    </div>
                                                )}
                                                {config.type === 'transferHook' &&
                                                    (!isTransferHookLoaded && transferHookError ? (
                                                        <div className="flex items-center gap-2">
                                                            <div
                                                                className="px-3 py-2 bg-muted rounded-xl text-sm text-destructive"
                                                                title={transferHookError}
                                                            >
                                                                Couldn&apos;t load
                                                            </div>
                                                            <Button
                                                                variant="secondary"
                                                                size="sm"
                                                                className="h-9 px-4 rounded-xl"
                                                                onClick={() => {
                                                                    if (token.address) {
                                                                        fetchTransferHookState(
                                                                            token.address,
                                                                            cluster?.url || '',
                                                                        );
                                                                    }
                                                                }}
                                                            >
                                                                Retry
                                                            </Button>
                                                        </div>
                                                    ) : !isTransferHookLoaded ? (
                                                        <div className="px-3 py-2 bg-muted rounded-xl text-sm text-muted-foreground">
                                                            Loading...
                                                        </div>
                                                    ) : currentTransferHookProgramId ? (
                                                        <div className="px-3 py-2 bg-muted rounded-xl font-mono text-sm">
                                                            {truncateAddress(currentTransferHookProgramId)}
                                                        </div>
                                                    ) : (
                                                        <div className="px-3 py-2 bg-muted rounded-xl text-sm text-muted-foreground">
                                                            Inactive
                                                        </div>
                                                    ))}
                                                {config.type === 'readonly' && (
                                                    <div className="px-3 py-2 bg-muted rounded-xl text-sm text-muted-foreground">
                                                        {typeof value === 'string' || typeof value === 'number'
                                                            ? value
                                                            : 'Enabled'}
                                                    </div>
                                                )}
                                                {config.editable && (
                                                    <Button
                                                        variant="secondary"
                                                        size="sm"
                                                        className="h-9 px-4 rounded-xl"
                                                        disabled={sdkName === 'TransferHook' && !isTransferHookLoaded}
                                                        onClick={() => {
                                                            if (sdkName === 'ScaledUiAmountConfig') {
                                                                setShowScaledUiEditor(true);
                                                            } else if (sdkName === 'TransferHook') {
                                                                setNewTransferHookProgramId(
                                                                    currentTransferHookProgramId || '',
                                                                );
                                                                if (token.address) {
                                                                    updateExtensionField(
                                                                        token.address,
                                                                        'transferHook',
                                                                        {
                                                                            error: null,
                                                                        },
                                                                    );
                                                                }
                                                                setShowTransferHookEditor(true);
                                                            }
                                                        }}
                                                    >
                                                        Edit
                                                    </Button>
                                                )}
                                            </div>
                                        </div>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                </div>
            </div>

            <AlertDialog
                open={unverifiedHookProgram !== null}
                onOpenChange={open => {
                    if (!open) setUnverifiedHookProgram(null);
                }}
            >
                <AlertDialogContent className="sm:rounded-2xl">
                    <AlertDialogHeader>
                        <div className="flex items-center gap-3 mb-2">
                            <div className="p-2 rounded-xl bg-amber-100 dark:bg-amber-900/50">
                                <AlertTriangle className="h-5 w-5 text-amber-600 dark:text-amber-400" />
                            </div>
                            <AlertDialogTitle>Attach an unverified hook program?</AlertDialogTitle>
                        </div>
                        <AlertDialogDescription asChild>
                            <div className="text-left space-y-2 text-sm text-muted-foreground">
                                <p className="font-mono break-all">{unverifiedHookProgram?.programId}</p>
                                <ul className="list-disc pl-5 space-y-1">
                                    {unverifiedHookProgram?.problems.map(problem => (
                                        <li key={problem} className="break-words">
                                            {problem}
                                        </li>
                                    ))}
                                </ul>
                                <p>Only attach it if you know the program will be ready before anyone transfers.</p>
                            </div>
                        </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                        <AlertDialogCancel className="rounded-xl">Cancel</AlertDialogCancel>
                        <AlertDialogAction
                            onClick={() => {
                                const programId = unverifiedHookProgram?.programId;
                                setUnverifiedHookProgram(null);
                                if (programId) void submitTransferHookProgram(programId);
                            }}
                            className="rounded-xl bg-amber-500 hover:bg-amber-600 text-white"
                        >
                            Attach anyway
                        </AlertDialogAction>
                    </AlertDialogFooter>
                </AlertDialogContent>
            </AlertDialog>
        </div>
    );
}

// Helper function to map display names (from creation) to SDK extension names
export function mapDisplayNameToSdkName(displayName: string): string {
    const mapping: Record<string, string> = {
        Metadata: 'TokenMetadata',
        'Metadata Pointer': 'MetadataPointer',
        Pausable: 'PausableConfig',
        'Scaled UI Amount': 'ScaledUiAmountConfig',
        'Default Account State': 'DefaultAccountState',
        'Default Account State (Initialized)': 'DefaultAccountState',
        'Default Account State (Frozen)': 'DefaultAccountState',
        'Default Account State (Allowlist)': 'DefaultAccountState',
        'Default Account State (Blocklist)': 'DefaultAccountState',
        'Confidential Balances': 'ConfidentialTransferMint',
        // Creation stores the policy alongside the label, so the bare name alone
        // never matches what is actually persisted — see the three
        // `token-creation/lib/*.ts` builders.
        'Confidential Balances (Opt-in)': 'ConfidentialTransferMint',
        'Confidential Balances (Approval required)': 'ConfidentialTransferMint',
        'Permanent Delegate': 'PermanentDelegate',
        'Transfer Fee': 'TransferFeeConfig',
        'Interest Bearing': 'InterestBearingConfig',
        'Non-Transferable': 'NonTransferable',
        'Transfer Hook': 'TransferHook',
        'Transfer Hook (Inactive)': 'TransferHook',
    };

    // Check if it's already an SDK name
    if (EXTENSION_CONFIG[displayName]) {
        return displayName;
    }

    // Map display name to SDK name
    return mapping[displayName] || displayName;
}
