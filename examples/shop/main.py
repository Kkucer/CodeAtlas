from pricing import Cart


def receipt(quantity: int) -> str:
    """按购买数量生成收据。"""
    cart = Cart(12.5)
    total = cart.checkout(quantity)
    return f"应付金额：{total:.2f} 元"


if __name__ == "__main__":
    print(receipt(3))
