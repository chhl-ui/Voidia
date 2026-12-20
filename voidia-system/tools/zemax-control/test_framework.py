"""框架测试"""

import sys
import os

from zemax_control import ZemaxConnection


def main():
    conn = ZemaxConnection()
    print("连接信息:", conn.connect())
    print("已连接:", conn.is_connected())

    # 创建新系统
    system = conn.create_new_system("Sequential")
    print("系统ID:", system.system_id)
    print("系统信息:", system.get_info())

    # 修改表面
    system.lde.set_surface(2, radius=100.0, thickness=10.0, glass="BK7")
    print("表面2:", system.lde.get_surface_at(2))

    # 保存
    system.save_as(r"C:\voidia-workspace\test_framework.zmx")
    print("已保存")

    conn.disconnect()
    print("已断开")


if __name__ == "__main__":
    main()
