"""非序列编辑器
封装 Non-Seq Editor (NCE) 操作。
"""


class NonSeqEditorError(Exception):
    """非序列编辑器异常"""
    pass


class NonSeqEditor:
    """非序列编辑器"""

    def __init__(self, system):
        self.system = system
        self.nce = system.nce
        self._nce_type = self.nce.GetType()

    @property
    def object_count(self):
        """对象数量"""
        return self.nce.NumberOfObjects

    @property
    def source_count(self):
        """光源数量"""
        return self.nce.NumberOfObjects

    def get_object(self, index):
        """
        获取对象

        Args:
            index: 对象行号（ZOS-API 1 基）

        Returns:
            对象信息
        """
        try:
            obj = self.nce.GetObjectAt(index)
            return {
                "index": index,
                "type": str(getattr(obj, "TypeName", None) or getattr(obj, "Type", "")),
                "comment": str(getattr(obj, "Comment", "") or ""),
            }
        except Exception as e:
            raise NonSeqEditorError(f"获取对象失败: {e}")

    def add_object(self, object_type=None, **kwargs):
        """
        添加对象（ZOS-API 使用 InsertNewObjectAt）

        Args:
            object_type: 可选 ObjectType 枚举值
            **kwargs: 可写属性

        Returns:
            新对象 1 基行号
        """
        try:
            insert_at = int(self.object_count) + 1
            obj = self.nce.InsertNewObjectAt(insert_at)
            if object_type is not None:
                if isinstance(object_type, str):
                    import System
                    enum_type = obj.GetType().GetProperty("Type").PropertyType
                    obj.ChangeType(obj.GetObjectTypeSettings(System.Enum.Parse(enum_type, object_type)))
                else:
                    obj.ChangeType(obj.GetObjectTypeSettings(object_type))
            for key, value in kwargs.items():
                if hasattr(obj, key):
                    setattr(obj, key, value)
            return int(self.object_count)
        except Exception as e:
            raise NonSeqEditorError(f"添加对象失败: {e}")

    def delete_object(self, index):
        """
        删除对象

        Args:
            index: 对象行号（1 基）

        Returns:
            是否成功
        """
        try:
            return bool(self.nce.RemoveObjectAt(index))
        except Exception as e:
            raise NonSeqEditorError(f"删除对象失败: {e}")

    def set_object_property(self, index, property_name, value):
        """
        设置对象属性

        Args:
            index: 对象行号（1 基）
            property_name: 属性名
            value: 属性值

        Returns:
            是否成功
        """
        try:
            obj = self.nce.GetObjectAt(index)
            setattr(obj, property_name, value)
            return True
        except Exception as e:
            raise NonSeqEditorError(f"设置对象属性失败: {e}")

    def close(self):
        """NCE 在 ZOS-API 中无 Close 方法（保留空实现兼容 finally 调用）"""
        return None


class NonSeqEditorManager:
    """非序列编辑器管理器"""

    def __init__(self, system):
        self.system = system

    def get_editor(self):
        """获取非序列编辑器"""
        return NonSeqEditor(self.system)

    def create_simple_source(self, source_type="SourceFile"):
        """
        创建简单光源

        Args:
            source_type: 光源类型

        Returns:
            光源索引
        """
        editor = self.get_editor()
        try:
            return editor.add_object(source_type)
        finally:
            editor.close()
