import { HttpException, HttpStatus } from '@nestjs/common';
import { formatCredits } from '../credits.util';

/**
 * The resolved provider/model has no price for this tenant, so the call is
 * refused before any provider call (fail closed, plan 6a). 422.
 */
export class ModelNotPricedError extends HttpException {
  constructor(
    readonly provider: string,
    readonly model: string,
  ) {
    super(
      {
        error: 'model_not_priced',
        message: `No price for model '${model}' on provider '${provider}'; the request was not sent`,
        provider,
        model,
      },
      HttpStatus.UNPROCESSABLE_ENTITY,
    );
  }
}

/**
 * The tenant cannot cover the reservation for this request, so the provider
 * is not called. 402 `insufficient_credits`, with credit strings (plan 6a).
 */
export class ReservationInsufficientCreditsError extends HttpException {
  constructor(
    readonly requiredUcr: bigint,
    readonly availableUcr: bigint,
  ) {
    super(
      {
        error: 'insufficient_credits',
        message: `Insufficient credits: ${formatCredits(requiredUcr)} required, ${formatCredits(availableUcr)} available`,
        required_credits: formatCredits(requiredUcr),
        available_credits: formatCredits(availableUcr),
      },
      HttpStatus.PAYMENT_REQUIRED,
    );
  }
}
