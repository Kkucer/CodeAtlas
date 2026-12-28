"""从 CodeAtlas 的流程视图查看订单校验、金额计算和批量处理。"""

from pricing import Cart


class Order:
    currency = "CNY"

    def __init__(self, price: float):
        self.cart = Cart(price)
        self.paid = False

    def quote(self, quantity: int) -> float:
        """先校验数量，再按购买件数计算折扣。"""
        if quantity <= 0:
            raise ValueError("数量必须为正")
        amount = self.cart.checkout(quantity)
        if quantity >= 10:
            amount *= 0.9
        return round(amount, 2)

    def pay(self, quantity: int) -> float:
        """同一笔订单只收款一次。"""
        if self.paid:
            return 0.0
        amount = self.quote(quantity)
        self.paid = True
        return amount


def batch_total(orders: list[Order], quantity: int) -> float:
    """汇总未付款订单，遇到无效数量就停止。"""
    total = 0.0
    for order in orders:
        if order.paid:
            continue
        try:
            total += order.pay(quantity)
        except ValueError:
            break
    return total
