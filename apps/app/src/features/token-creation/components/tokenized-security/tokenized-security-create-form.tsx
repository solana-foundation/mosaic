import { TokenizedSecurityOptions, TokenizedSecurityCreationResult } from '@/types/token';
import { TokenizedSecurityBasicParams } from './tokenized-security-basic-params';
import { TokenizedSecurityFeaturesStep } from './tokenized-security-features-step';
import { TokenizedSecurityCreationResultDisplay } from './tokenized-security-creation-result';
import { createTokenizedSecurity } from '@/features/token-creation/lib/tokenized-security';
import type { TransactionModifyingSigner } from '@solana/kit';
import { useTokenCreationForm } from '@/features/token-creation/hooks/use-token-creation-form';
import { TokenCreateFormBase } from '../token-create-form-base';
import { Step } from '../form-stepper';
import { AuthorityParams, hasInvalidAuthority } from '../authority-params';
import { tokenizedSecurityAuthorityFields } from '../authority-fields';
import { isAuditorKeyInvalid } from '../confidential-balances-config';
import { isTransferHookProgramIdMissing } from '../transfer-hook-config';

interface TokenizedSecurityCreateFormProps {
    transactionSendingSigner: TransactionModifyingSigner<string>;
    rpcUrl?: string;
    onTokenCreated?: () => void;
    onCancel?: () => void;
    onClose?: () => void;
}

const STEPS: Step[] = [
    { id: 'identity', label: 'Token Identity' },
    { id: 'features', label: 'Features' },
    { id: 'authorities', label: 'Authorities' },
];

const INITIAL_OPTIONS: TokenizedSecurityOptions = {
    name: '',
    symbol: '',
    decimals: '6',
    uri: '',
    aclMode: 'blocklist',
    enableSrfc37: false,
    mintAuthority: '',
    metadataAuthority: '',
    pausableAuthority: '',
    confidentialBalancesAuthority: '',
    permanentDelegateAuthority: '',
    permissionedBurnAuthority: '',
    scaledUiAmountAuthority: '',
    freezeAuthority: '',
    // Matches the SDK default, so the mint is unchanged unless the user picks otherwise.
    confidentialBalancesPolicy: 'whitelist',
    auditorElgamalPubkey: '',
    multiplier: '1',
    // Off by default, so the mint is unchanged unless the user adds the hook.
    enableTransferHook: false,
    transferHookInactive: true,
    transferHookProgramId: '',
    transferHookAuthority: '',
};

function canProceed(step: number, options: TokenizedSecurityOptions): boolean {
    if (step === 0) {
        return !!(options.name && options.symbol && options.decimals);
    }
    // Step 1 renders the confidential-balances and transfer-hook cards, so mirror their inline errors.
    if (step === 1) {
        return !isAuditorKeyInvalid(options.auditorElgamalPubkey) && !isTransferHookProgramIdMissing(options);
    }
    if (step === 2) {
        return !hasInvalidAuthority(options, tokenizedSecurityAuthorityFields(options));
    }
    return true;
}

export function TokenizedSecurityCreateForm({
    transactionSendingSigner,
    rpcUrl,
    onTokenCreated,
    onCancel,
    onClose,
}: TokenizedSecurityCreateFormProps) {
    const formState = useTokenCreationForm<TokenizedSecurityOptions, TokenizedSecurityCreationResult>({
        initialOptions: INITIAL_OPTIONS,
        createToken: createTokenizedSecurity,
        templateId: 'tokenized-security',
        totalSteps: 3,
        canProceed,
        transactionSendingSigner,
        rpcUrl,
        onTokenCreated,
    });

    return (
        <TokenCreateFormBase
            steps={STEPS}
            submitLabel="Create Tokenized Security"
            onCancel={onCancel}
            {...formState}
            renderStep={(step, options, setOption) => {
                switch (step) {
                    case 0:
                        return (
                            <TokenizedSecurityBasicParams
                                options={options}
                                onInputChange={
                                    setOption as (
                                        field: keyof TokenizedSecurityOptions,
                                        value: string | boolean,
                                    ) => void
                                }
                            />
                        );
                    case 1:
                        return (
                            <TokenizedSecurityFeaturesStep
                                options={options}
                                onInputChange={
                                    setOption as (
                                        field: keyof TokenizedSecurityOptions,
                                        value: string | boolean,
                                    ) => void
                                }
                            />
                        );
                    case 2:
                        return (
                            <AuthorityParams
                                idPrefix="tokenized-security"
                                options={options}
                                fields={tokenizedSecurityAuthorityFields(options)}
                                onInputChange={setOption}
                                alwaysExpanded
                            />
                        );
                    default:
                        return null;
                }
            }}
            renderResult={result => <TokenizedSecurityCreationResultDisplay result={result} onClose={onClose} />}
        />
    );
}
