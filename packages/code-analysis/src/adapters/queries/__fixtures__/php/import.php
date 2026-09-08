<?php

namespace App\Billing;

use App\Payments\PaymentGateway;
use App\Payments\Exceptions\PaymentFailedException as PaymentError;

class InvoiceService
{
    public function charge(PaymentGateway $gateway): void
    {
        // ...
    }
}
