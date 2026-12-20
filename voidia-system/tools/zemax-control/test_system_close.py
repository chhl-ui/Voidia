"""测试系统关闭"""

from zemax_control import ZemaxConnection

conn = ZemaxConnection()
conn.connect()
system = conn.create_new_system("Sequential")
print("系统ID:", system.system_id)

# 尝试不同的关闭方式
print("系统方法:")
for m in system.system.GetType().GetMethods():
    print("  ", m.Name)

conn.disconnect()
