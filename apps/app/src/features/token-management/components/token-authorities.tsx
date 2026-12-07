import { useState, useEffect } from 'react';
import { Button } from '@/components/ui/button';
import { Check, X, Trash2, AlertTriangle, Lock } from 'lucide-react';
import { Spinner } from '@/components/ui/spinner';
import { WarningText } from '@/components/ui/warning-text';
import { TokenDisplay } from '@/types/token';
import { updateTokenAuthority, removeTokenAuthority } from '@/features/token-management/lib/authority';
import { checkTransferHookProgram } from '@/features/token-management/lib/transfer-hook';
import { useTokenExtensionStore, useTransferHookState } from '@/stores/token-extension-store';
import { getRpcUrl, getTokenAuthorities, type TokenAuthorities as BlockchainAuthorities } from '@/lib/solana/rpc';
import { AuthorityType } from '@solana-program/token-2022';
import { isAddress } from '@solana/kit';
import { useConnector } from '@solana/connector/react';
import { useConnectorSigner } from '@/features/wallet/hooks/use-connector-signer';
import { handleError } from '@/lib/errors';
import { toast } from '@/components/ui/sonner';
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
    AlertDialogTrigger,
} from '@/components/ui/alert-dialog';

/**
 * Supported authority roles in this component.
 * This is a subset of AuthorityType plus 'Metadata' for token metadata updates.
 */
type SupportedAuthorityRole =
    | typeof AuthorityType.MintTokens
    | typeof AuthorityType.FreezeAccount
    | typeof AuthorityType.Pause
    | typeof AuthorityType.ConfidentialTransferMint
    | typeof AuthorityType.PermanentDelegate
    | typeof AuthorityType.ScaledUiAmount
    | typeof AuthorityType.TransferHookProgramId
    | 'Metadata';

/**
 * Maps authority roles to their corresponding property keys in BlockchainAuthorities.
 * Used to look up the correct authority value from the blockchain response.
 */
const AUTHORITY_ROLE_TO_KEY: Record<SupportedAuthorityRole, keyof BlockchainAuthorities> = {
    [AuthorityType.MintTokens]: 'mintAuthority',
    [AuthorityType.FreezeAccount]: 'freezeAuthority',
    Metadata: 'metadataAuthority',
    [AuthorityType.Pause]: 'pausableAuthority',
    [AuthorityType.ConfidentialTransferMint]: 'confidentialBalancesAuthority',
    [AuthorityType.PermanentDelegate]: 'permanentDelegateAuthority',
    [AuthorityType.ScaledUiAmount]: 'scaledUiAmountAuthority',
    [AuthorityType.TransferHookProgramId]: 'transferHookAuthority',
};

/**
 * Descriptions shown when an authority has been revoked (locked).
 * These explain the consequence of the authority being removed.
 */
const LOCKED_DESCRIPTIONS: Record<SupportedAuthorityRole, string> = {
    [AuthorityType.MintTokens]: 'Fixed token supply. No more tokens can be minted.',
    [AuthorityType.FreezeAccount]: 'Accounts cannot be frozen or unfrozen.',
    Metadata: 'Token metadata cannot be updated.',
    [AuthorityType.Pause]: 'Token transfers cannot be paused or unpaused.',
    [AuthorityType.ConfidentialTransferMint]: 'Confidential transfer settings cannot be changed.',
    [AuthorityType.PermanentDelegate]: 'No delegate can transfer or burn tokens from any account.',
    [AuthorityType.ScaledUiAmount]: 'Token display multiplier cannot be updated.',
    [AuthorityType.TransferHookProgramId]: 'The transfer hook program id cannot be changed.',
};

interface TokenAuthoritiesProps {
    token: TokenDisplay;
    setError: (error: string) => void;
}

interface AuthorityInfo {
    label: string;
    description: string;
    role: SupportedAuthorityRole;
    currentAuthority?: string;
    isEditing: boolean;
    newAuthority: string;
    isLoading: boolean;
}

export function TokenAuthorities({ setError, token }: TokenAuthoritiesProps) {
    // Create base authorities array with descriptions
    const baseAuthorities: AuthorityInfo[] = [
        {
            label: 'Mint Authority',
            description: 'This wallet can create new tokens.',
            role: AuthorityType.MintTokens,
            currentAuthority: token.mintAuthority,
            isEditing: false,
            newAuthority: '',
            isLoading: false,
        },
        {
            label: 'Freeze Authority',
            description: 'This wallet can freeze and unfreeze token accounts.',
            role: AuthorityType.FreezeAccount,
            currentAuthority: token.freezeAuthority,
            isEditing: false,
            newAuthority: '',
            isLoading: false,
        },
        {
            label: 'Metadata Authority',
            description: 'This wallet can update token metadata.',
            role: 'Metadata',
            currentAuthority: token.metadataAuthority,
            isEditing: false,
            newAuthority: '',
            isLoading: false,
        },
        {
            label: 'Pausable Authority',
            description: 'This wallet can pause and unpause all token transfers.',
            role: AuthorityType.Pause,
            currentAuthority: token.pausableAuthority,
            isEditing: false,
            newAuthority: '',
            isLoading: false,
        },
        {
            label: 'Confidential Balances Authority',
            description: 'This wallet can manage confidential transfer settings.',
            role: AuthorityType.ConfidentialTransferMint,
            currentAuthority: token.confidentialBalancesAuthority,
            isEditing: false,
            newAuthority: '',
            isLoading: false,
        },
        {
            label: 'Permanent Delegate Authority',
            description: 'This wallet can transfer or burn tokens from any account.',
            role: AuthorityType.PermanentDelegate,
            currentAuthority: token.permanentDelegateAuthority,
            isEditing: false,
            newAuthority: '',
            isLoading: false,
        },
        {
            label: 'Scaled UI Amount Authority',
            description: 'This wallet can update the token display multiplier.',
            role: AuthorityType.ScaledUiAmount,
            currentAuthority: token.scaledUiAmountAuthority,
            isEditing: false,
            newAuthority: '',
            isLoading: false,
        },
        {
            label: 'Transfer Hook Authority',
            description: 'This wallet can attach or detach the transfer hook program.',
            role: AuthorityType.TransferHookProgramId,
            currentAuthority: token.transferHookAuthority,
            isEditing: false,
            newAuthority: '',
            isLoading: false,
        },
    ];

    const [authorities, setAuthorities] = useState<AuthorityInfo[]>(baseAuthorities);
    const [isLoadingAuthorities, setIsLoadingAuthorities] = useState(false);
    const { selectedAccount, cluster } = useConnector();

    // Get RPC URL from the current cluster
    const rpcUrl = getRpcUrl(cluster?.url);

    // Use the connector signer hook which provides a kit-compatible transaction signer
    const transactionSendingSigner = useConnectorSigner();

    // The hook program revoking the transfer hook authority would lock in. The store tracks it from
    // chain and from attaches made in the Extensions tab. undefined means it hasn't been read from
    // chain yet, null means no program is attached.
    const { programId: storedHookProgramId, loaded: isHookProgramLoaded } = useTransferHookState(token.address);
    const hookProgramId: string | null | undefined = isHookProgramLoaded ? storedHookProgramId : undefined;
    // Set when the attached hook program would fail transfers today (checked as the revoke dialog opens)
    const [hookProgramProblem, setHookProgramProblem] = useState<string | null>(null);

    const checkHookProgramBeforeRevoke = async () => {
        setHookProgramProblem(null);
        if (!token.address || !hookProgramId) return;
        try {
            const check = await checkTransferHookProgram({ mint: token.address, programId: hookProgramId, rpcUrl });
            if (check.program !== 'executable') {
                setHookProgramProblem('No executable program is deployed at the attached hook address.');
            } else if (check.validationAccount.status !== 'initialized') {
                setHookProgramProblem(
                    "The hook program has not initialised this token's extra-account-metas validation account.",
                );
            }
        } catch {
            // Advisory only: the irreversibility warning stands on its own if the check can't run
        }
    };

    // Fetch current authorities from blockchain
    useEffect(() => {
        // Set on cleanup: a read still in flight when the user leaves the tab, or when the mint or
        // RPC changes, must not overwrite newer state.
        let cancelled = false;

        const fetchAuthorities = async () => {
            if (!token.address) return;

            setIsLoadingAuthorities(true);
            try {
                const readStartedAt = Date.now();
                const blockchainAuthorities = await getTokenAuthorities(token.address, rpcUrl);
                if (cancelled) return;
                // Share the hook program id with the store too: the page-level read may have failed,
                // and the revoke dialog must not treat an unread hook as "none attached".
                useTokenExtensionStore
                    .getState()
                    .syncTransferHookProgramId(
                        token.address,
                        blockchainAuthorities.transferHookProgramId ?? null,
                        readStartedAt,
                    );

                setAuthorities(prev =>
                    prev.map(auth => {
                        const chainAuthority = blockchainAuthorities[AUTHORITY_ROLE_TO_KEY[auth.role]];
                        return {
                            ...auth,
                            // Chain data is authoritative for the transfer hook authority: falling back
                            // would keep showing a revoked address as active.
                            currentAuthority:
                                auth.role === AuthorityType.TransferHookProgramId
                                    ? chainAuthority
                                    : (chainAuthority ?? auth.currentAuthority),
                        };
                    }),
                );
            } catch (error) {
                if (cancelled) return;
                // Silently handles expected errors like "Mint account not found" or "Not a Token-2022 mint"
                // These indicate the token may not exist on this network - continue with local data
                handleError(error, setError, 'Failed to fetch authorities');
            } finally {
                if (!cancelled) setIsLoadingAuthorities(false);
            }
        };

        fetchAuthorities();
        return () => {
            cancelled = true;
        };
    }, [token.address, rpcUrl, setError]);

    const startEditing = (index: number) => {
        setAuthorities(prev =>
            prev.map((auth, i) =>
                i === index
                    ? {
                          ...auth,
                          isEditing: true,
                          newAuthority: auth.currentAuthority || '',
                      }
                    : auth,
            ),
        );
    };

    const cancelEditing = (index: number) => {
        setAuthorities(prev =>
            prev.map((auth, i) => (i === index ? { ...auth, isEditing: false, newAuthority: '' } : auth)),
        );
    };

    const updateAuthority = async (index: number) => {
        if (!token.address || !transactionSendingSigner) return;

        const authority = authorities[index];
        if (!authority.newAuthority.trim()) return;

        setAuthorities(prev => prev.map((auth, i) => (i === index ? { ...auth, isLoading: true } : auth)));

        try {
            const result = await updateTokenAuthority(
                {
                    mint: token.address,
                    role: authority.role,
                    newAuthority: authority.newAuthority.trim(),
                    rpcUrl,
                },
                transactionSendingSigner,
            );

            if (result.success) {
                setAuthorities(prev =>
                    prev.map((auth, i) =>
                        i === index
                            ? {
                                  ...auth,
                                  currentAuthority: authority.newAuthority.trim(),
                                  isEditing: false,
                                  newAuthority: '',
                                  isLoading: false,
                              }
                            : auth,
                    ),
                );
                toast.success(`${authority.label} updated`);
            } else {
                setError(`Failed to update authority: ${result.error}`);
            }
        } catch (error) {
            handleError(error, setError, 'Failed to update authority');
        } finally {
            setAuthorities(prev => prev.map((auth, i) => (i === index ? { ...auth, isLoading: false } : auth)));
        }
    };

    const revokeAuthority = async (index: number) => {
        if (!token.address || !transactionSendingSigner) return;

        const authority = authorities[index];

        setAuthorities(prev => prev.map((auth, i) => (i === index ? { ...auth, isLoading: true } : auth)));

        try {
            const result = await removeTokenAuthority(
                {
                    mint: token.address,
                    role: authority.role,
                    rpcUrl,
                },
                transactionSendingSigner,
            );

            if (result.success) {
                setAuthorities(prev =>
                    prev.map((auth, i) =>
                        i === index
                            ? {
                                  ...auth,
                                  currentAuthority: undefined,
                                  isEditing: false,
                                  newAuthority: '',
                                  isLoading: false,
                              }
                            : auth,
                    ),
                );
                toast.success(`${authority.label} revoked`);
            } else {
                setError(`Failed to revoke authority: ${result.error}`);
            }
        } catch (error) {
            handleError(error, setError, 'Failed to revoke authority');
        } finally {
            setAuthorities(prev => prev.map((auth, i) => (i === index ? { ...auth, isLoading: false } : auth)));
        }
    };

    const validateSolanaAddress = (address: string) => {
        return isAddress(address);
    };

    const truncateAddress = (address: string) => {
        return `${address.slice(0, 8)}... ${address.slice(-7)}`;
    };

    if (isLoadingAuthorities) {
        return (
            <div className="rounded-2xl border bg-card p-8 flex items-center justify-center">
                <Spinner size={24} className="text-muted-foreground" />
            </div>
        );
    }

    return (
        <div className="rounded-3xl border bg-card overflow-hidden">
            <div className="divide-y divide-border">
                {authorities.map((authority, index) => {
                    const isLocked = !authority.currentAuthority;

                    return (
                        <div key={authority.role} className="p-5">
                            {authority.isEditing ? (
                                // Edit mode
                                <div className="space-y-4">
                                    <div>
                                        <h3 className="font-semibold text-foreground">{authority.label}</h3>
                                        <p className="text-sm text-muted-foreground mt-0.5">{authority.description}</p>
                                    </div>
                                    <div className="flex items-center gap-2">
                                        <input
                                            type="text"
                                            placeholder="Enter new authority address"
                                            value={authority.newAuthority}
                                            onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                                                setAuthorities(prev =>
                                                    prev.map((auth, i) =>
                                                        i === index ? { ...auth, newAuthority: e.target.value } : auth,
                                                    ),
                                                )
                                            }
                                            className="flex-1 h-10 rounded-xl border border-input bg-background px-3 py-2 text-sm font-mono ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
                                        />
                                        <Button
                                            size="sm"
                                            className="h-10 px-4 rounded-xl"
                                            onClick={() => updateAuthority(index)}
                                            disabled={
                                                authority.isLoading || !validateSolanaAddress(authority.newAuthority)
                                            }
                                        >
                                            {authority.isLoading ? (
                                                <Spinner size={16} />
                                            ) : (
                                                <Check className="h-4 w-4" />
                                            )}
                                        </Button>
                                        <Button
                                            variant="outline"
                                            size="sm"
                                            className="h-10 px-4 rounded-xl"
                                            onClick={() => cancelEditing(index)}
                                            disabled={authority.isLoading}
                                        >
                                            <X className="h-4 w-4" />
                                        </Button>
                                    </div>
                                    <WarningText
                                        show={
                                            !!authority.newAuthority && !validateSolanaAddress(authority.newAuthority)
                                        }
                                    >
                                        Please enter a valid Solana address
                                    </WarningText>
                                </div>
                            ) : isLocked ? (
                                // Locked/Revoked mode
                                <div className="flex items-center justify-between gap-4">
                                    <div className="flex-1 min-w-0">
                                        <h3 className="font-semibold text-foreground">{authority.label}</h3>
                                        <p className="text-sm text-muted-foreground mt-0.5">
                                            {LOCKED_DESCRIPTIONS[authority.role]}
                                        </p>
                                    </div>
                                    <div className="flex items-center gap-2 shrink-0">
                                        <div className="px-3 py-2 bg-muted/50 rounded-xl text-sm text-muted-foreground flex items-center gap-2">
                                            <Lock className="h-3.5 w-3.5" />
                                            None
                                        </div>
                                    </div>
                                </div>
                            ) : (
                                // View mode
                                <div className="flex items-center justify-between gap-4">
                                    <div className="flex-1 min-w-0">
                                        <h3 className="font-semibold text-foreground">{authority.label}</h3>
                                        <p className="text-sm text-muted-foreground mt-0.5">{authority.description}</p>
                                    </div>
                                    <div className="flex items-center gap-2 shrink-0">
                                        <div className="px-3 py-2 bg-muted rounded-xl font-mono text-sm">
                                            {truncateAddress(authority.currentAuthority!)}
                                        </div>
                                        <Button
                                            variant="secondary"
                                            size="sm"
                                            className="h-9 px-4 rounded-xl"
                                            onClick={() => startEditing(index)}
                                            disabled={!selectedAccount || authority.isLoading}
                                        >
                                            Edit
                                        </Button>
                                        <AlertDialog
                                            onOpenChange={open => {
                                                if (open && authority.role === AuthorityType.TransferHookProgramId) {
                                                    void checkHookProgramBeforeRevoke();
                                                }
                                            }}
                                        >
                                            <AlertDialogTrigger asChild>
                                                <Button
                                                    variant="outline"
                                                    size="sm"
                                                    className="h-9 px-3 rounded-xl text-red-600 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-950/30 border-red-200 dark:border-red-800"
                                                    disabled={!selectedAccount || authority.isLoading}
                                                >
                                                    {authority.isLoading ? (
                                                        <Spinner size={14} />
                                                    ) : (
                                                        <Trash2 className="h-4 w-4" />
                                                    )}
                                                </Button>
                                            </AlertDialogTrigger>
                                            <AlertDialogContent className="sm:rounded-2xl">
                                                <AlertDialogHeader>
                                                    <div className="flex items-center gap-3 mb-2">
                                                        <div className="p-2 rounded-xl bg-red-100 dark:bg-red-900/50">
                                                            <AlertTriangle className="h-5 w-5 text-red-600 dark:text-red-400" />
                                                        </div>
                                                        <AlertDialogTitle>Revoke {authority.label}?</AlertDialogTitle>
                                                    </div>
                                                    <AlertDialogDescription className="text-left">
                                                        This action is <strong>irreversible</strong>. Once revoked, no
                                                        one will be able to perform actions that require this authority.
                                                        {authority.role === AuthorityType.MintTokens && (
                                                            <span className="block mt-2 text-red-600 dark:text-red-400">
                                                                Warning: Revoking mint authority means no more tokens
                                                                can ever be minted.
                                                            </span>
                                                        )}
                                                        {authority.role === AuthorityType.FreezeAccount && (
                                                            <span className="block mt-2 text-red-600 dark:text-red-400">
                                                                Warning: Revoking freeze authority means accounts can
                                                                never be frozen or unfrozen.
                                                            </span>
                                                        )}
                                                        {authority.role === AuthorityType.TransferHookProgramId &&
                                                            (hookProgramId ? (
                                                                <span className="block mt-2 text-red-600 dark:text-red-400">
                                                                    Warning: this token&apos;s transfer hook is set to{' '}
                                                                    <span className="font-mono break-all">
                                                                        {hookProgramId}
                                                                    </span>
                                                                    . Once you revoke this authority the hook can never
                                                                    be changed or cleared: every transfer of this token
                                                                    will call that program, forever.
                                                                    {hookProgramProblem && (
                                                                        <span className="block mt-2 font-semibold">
                                                                            {hookProgramProblem} Transfers of this token
                                                                            currently fail. Once revoked, the hook
                                                                            address can&apos;t be changed or cleared, so
                                                                            transfers stay broken until a working
                                                                            program is deployed at that address and
                                                                            initialises this token&apos;s validation
                                                                            account.
                                                                        </span>
                                                                    )}
                                                                </span>
                                                            ) : hookProgramId === undefined ? (
                                                                <span className="block mt-2 text-red-600 dark:text-red-400">
                                                                    Warning: couldn&apos;t read which hook program is
                                                                    attached to this token. Revoking locks in whatever
                                                                    is attached now, including none; check the
                                                                    Extensions tab before revoking.
                                                                </span>
                                                            ) : (
                                                                <span className="block mt-2 text-red-600 dark:text-red-400">
                                                                    Warning: no hook program is attached. Revoking this
                                                                    authority keeps the transfer hook inactive forever;
                                                                    no program can ever be attached.
                                                                </span>
                                                            ))}
                                                    </AlertDialogDescription>
                                                </AlertDialogHeader>
                                                <AlertDialogFooter>
                                                    <AlertDialogCancel className="rounded-xl">Cancel</AlertDialogCancel>
                                                    <AlertDialogAction
                                                        onClick={() => revokeAuthority(index)}
                                                        className="rounded-xl bg-red-500 hover:bg-red-600 text-white"
                                                    >
                                                        Revoke Authority
                                                    </AlertDialogAction>
                                                </AlertDialogFooter>
                                            </AlertDialogContent>
                                        </AlertDialog>
                                    </div>
                                </div>
                            )}
                        </div>
                    );
                })}
            </div>

            {!selectedAccount && (
                <div className="border-t p-4 bg-amber-50 dark:bg-amber-950/30">
                    <p className="text-sm text-amber-700 dark:text-amber-300 text-center">
                        Connect your wallet to manage authorities
                    </p>
                </div>
            )}
        </div>
    );
}
