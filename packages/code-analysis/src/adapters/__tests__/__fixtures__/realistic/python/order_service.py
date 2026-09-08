"""A realistic, un-trimmed Python module (not a minimal purpose-built fixture) used only by
tree-sitter-code-parser.integration.test.ts. Deliberately uses absolute-style `from x import y`
imports, not relative (`from .x import y`) ones — PYTHON_IMPORTS_QUERY (queries/python.ts, a
pre-existing, frozen-for-this-phase file) only matches a bare `dotted_name` `module_name` field;
a relative import's leading dot(s) parse as a `relative_import` node instead, which the existing
query doesn't capture (a real, pre-existing gap noted here rather than silently worked around)."""

import logging
from dataclasses import dataclass
from typing import Optional

from payments import PaymentGateway, PaymentError
from inventory import InventoryRepository

logger = logging.getLogger(__name__)


@dataclass
class OrderLine:
    product_id: str
    quantity: int
    unit_price_cents: int


class Order:
    def __init__(self, customer_id, lines):
        self.customer_id = customer_id
        self.lines = lines
        self.charge_id = None

    def total_cents(self):
        return sum(line.quantity * line.unit_price_cents for line in self.lines)

    def mark_paid(self, charge_id):
        self.charge_id = charge_id


class OrderService:
    def __init__(self, gateway, inventory):
        self.gateway = gateway
        self.inventory = inventory

    def place_order(self, order):
        self.reserve_stock(order)
        try:
            charge_id = self.gateway.charge(order.total_cents(), order.customer_id)
        except PaymentError as exc:
            self.release_stock(order)
            return failure(str(exc))
        return self.finalize_order(order, charge_id)

    def reserve_stock(self, order):
        for line in order.lines:
            self.inventory.reserve(line.product_id, line.quantity)

    def release_stock(self, order):
        for line in order.lines:
            self.inventory.release(line.product_id, line.quantity)

    def finalize_order(self, order, charge_id):
        order.mark_paid(charge_id)
        log_order_completed(order)
        return success(order)


def success(order):
    return {"status": "success", "order": order}


def failure(reason):
    return {"status": "failure", "reason": reason}


def log_order_completed(order):
    logger.info("order completed for customer %s", order.customer_id)
