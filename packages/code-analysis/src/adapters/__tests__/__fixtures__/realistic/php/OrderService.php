<?php
// A realistic, un-trimmed PHP module (not a minimal purpose-built fixture) used only by
// tree-sitter-code-parser.integration.test.ts.

namespace App\Orders;

use App\Payments\PaymentGateway;
use App\Payments\Exceptions\PaymentFailedException as PaymentError;
use App\Inventory\InventoryRepository;

class OrderService
{
    private PaymentGateway $gateway;
    private InventoryRepository $inventory;

    public function __construct(PaymentGateway $gateway, InventoryRepository $inventory)
    {
        $this->gateway = $gateway;
        $this->inventory = $inventory;
    }

    public function placeOrder(Order $order): OrderResult
    {
        $this->reserveStock($order);

        try {
            $charge = $this->gateway->charge($order->total(), $order->customerId);
        } catch (PaymentError $e) {
            $this->releaseStock($order);
            return OrderResult::failed($e->getMessage());
        }

        return $this->finalizeOrder($order, $charge);
    }

    private function reserveStock(Order $order): void
    {
        foreach ($order->lines() as $line) {
            $this->inventory->reserve($line->productId, $line->quantity);
        }
    }

    private function releaseStock(Order $order): void
    {
        foreach ($order->lines() as $line) {
            $this->inventory->release($line->productId, $line->quantity);
        }
    }

    private function finalizeOrder(Order $order, string $chargeId): OrderResult
    {
        $order->markPaid($chargeId);
        return OrderResult::success($order);
    }
}

interface OrderResult
{
    public static function success(Order $order): self;

    public static function failed(string $reason): self;
}

trait Loggable
{
    public function log(string $message): void
    {
        error_log(static::class . ': ' . $message);
    }
}
